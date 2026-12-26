/**
 * 可移植 CI 回归门（门禁包 v1 / 无头执行）测试。
 *
 * 全部使用临时数据目录与内存桩：不读写真实 .starup、不调用真实大模型、不依赖 Docker。
 * 覆盖：规范化哈希与完整性、严格解析、构建（pinned/previous/explicit 与错误）、
 * 无头执行（pass/blocked/inconclusive、单条异常隔离、cwd 防逃逸、minPassRate 策略）、
 * 真实受控执行小用例（node -e）、JUnit 渲染、HTTP /api/evals/gate-bundle。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { createWebApp } from '../app';
import {
  EvalService,
  MAX_EVAL_BUNDLE_CASES,
  buildEvalGateBundle,
  clearEvalBaseline,
  setEvalBaseline,
  type EvalExecFn,
} from '../eval';
import {
  EVAL_GATE_BUNDLE_FORMAT,
  EVAL_GATE_EXIT_CODES,
  EVAL_GATE_REPORT_FORMAT,
  computeEvalGateBundleHash,
  parseEvalGateBundle,
  readHarnessVersion,
  renderEvalGateJUnit,
  runEvalGateBundle,
  verifyEvalGateBundle,
  type EvalGateExecFn,
  type RunEvalGateOptions,
} from '../evalGate';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';
import { DEFAULT_DOCKER_IMAGE, type ControlledExecResult } from '../sandbox';
import { WebStore } from '../store';
import {
  BadRequestError,
  NotFoundError,
  type EvalCaseCreateInput,
  type EvalGateBundle,
  type EvalGateBundleCase,
  type EvalGateBundlePayload,
  type EvalGateItem,
  type EvalGateReport,
} from '../types';

jest.setTimeout(90000);

const NOW = 1_800_000_000_000;
const SAMPLE_HASH = 'a'.repeat(64);

let tmpBase = '';
const stores: WebStore[] = [];
const servers: http.Server[] = [];
let seq = 0;

beforeAll(() => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-eval-gate-'));
});

afterAll(() => {
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    /* Windows 文件句柄延迟释放时忽略清理失败（临时目录） */
  }
});

function rmQuiet(p: string): void {
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

function freshStore(label: string): WebStore {
  seq += 1;
  const store = new WebStore(path.join(tmpBase, `${label}-${seq}`));
  stores.push(store);
  return store;
}

function mkWorkDir(label: string, subdirs: string[] = ['sub', 'sub/inner']): { tmp: string; root: string } {
  seq += 1;
  const tmp = path.join(tmpBase, `${label}-${seq}`);
  const root = path.join(tmp, 'ws');
  fs.mkdirSync(root, { recursive: true });
  for (const d of subdirs) fs.mkdirSync(path.join(root, d), { recursive: true });
  return { tmp, root };
}

function makeWorkspace(store: WebStore, wsPath: string, id: string): string {
  store.insertWorkspace({
    id,
    name: `评测工作区 ${id}`,
    path: wsPath,
    baseBranch: null,
    color: '#2c5f63',
    createdAt: NOW,
    updatedAt: NOW,
  });
  return id;
}

// ─────────────────────────── 执行桩 ───────────────────────────

function makeResult(
  kind: 'passed' | 'failed' | 'timeout' | 'error',
  over: { exitCode?: number | null; durationMs?: number; stdout?: string; stderr?: string; error?: string; backend?: string } = {}
): ControlledExecResult {
  const durationMs = over.durationMs ?? 5;
  const meta: any = {
    backend: over.backend ?? 'local',
    backendSetting: 'local',
    exitCode: null,
    signal: null,
    durationMs,
    timedOut: false,
    aborted: false,
    truncated: false,
  };
  if (kind === 'passed') {
    meta.exitCode = 0;
    return { success: true, stdout: over.stdout ?? 'ok', stderr: over.stderr ?? '', metadata: meta };
  }
  if (kind === 'failed') {
    meta.exitCode = over.exitCode ?? 1;
    const out: any = { success: false, stdout: over.stdout ?? '', stderr: over.stderr ?? '', metadata: meta };
    if (over.error !== undefined) out.error = over.error;
    return out;
  }
  if (kind === 'timeout') {
    meta.timedOut = true;
    return { success: false, stdout: over.stdout ?? '', stderr: over.stderr ?? '', error: over.error ?? '命令执行超时', metadata: meta };
  }
  const out: any = { success: false, stdout: over.stdout ?? '', stderr: over.stderr ?? '', metadata: meta };
  if (over.error !== undefined) out.error = over.error;
  return out;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
}
function deferred<T = void>(): Deferred<T> {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const tick = (ms = 20) => new Promise<void>((r) => setTimeout(r, ms));

function makeStubExec(
  behavior: Record<string, (opts: any) => ControlledExecResult | Promise<ControlledExecResult>>
): { exec: EvalExecFn; calls: any[] } {
  const calls: any[] = [];
  const exec: EvalExecFn = async (opts: any) => {
    calls.push(opts);
    const handler = behavior[opts.command];
    if (handler) return await handler(opts);
    return makeResult('passed', { stdout: `ran ${opts.command}` });
  };
  return { exec, calls };
}

// ─────────────────────────── 门禁包工厂 ───────────────────────────

function makeCase(over: Partial<EvalGateBundleCase> = {}): EvalGateBundleCase {
  return {
    caseId: 'c1',
    title: '用例一',
    description: '说明',
    command: 'cmd:pass',
    cwd: '.',
    timeoutMs: 120000,
    baselineStatus: 'passed',
    ...over,
  };
}

function makePayload(over: Partial<EvalGateBundlePayload> = {}): EvalGateBundlePayload {
  return {
    format: EVAL_GATE_BUNDLE_FORMAT,
    exportedAt: NOW,
    harnessVersion: '26.12.1',
    workspaceName: '工作区',
    baseline: { runId: 'run-base', source: 'previous', capturedAt: NOW - 1000, total: 1, passed: 1, failed: 0, error: 0, skipped: 0 },
    cases: [makeCase()],
    ...over,
  };
}

/** 生成自洽的门禁包（payloadHash 按给定内容计算；传 hashOver 可模拟“内容/哈希不匹配”）。 */
function makeBundle(over: Partial<EvalGateBundlePayload> = {}, hashOver?: Partial<EvalGateBundlePayload>): EvalGateBundle {
  const payload = makePayload(over);
  const hashPayload = (hashOver ? { ...payload, ...hashOver } : payload) as EvalGateBundlePayload;
  return { ...payload, payloadHash: computeEvalGateBundleHash(hashPayload) };
}

/** 把自洽包克隆后按 mutator 篡改并序列化（JSON 中 undefined 字段会消失，可用于测试缺字段）。 */
function mutateBundle(mutate: (clone: any) => void, base: EvalGateBundle = makeBundle()): string {
  const clone: any = JSON.parse(JSON.stringify(base));
  mutate(clone);
  return JSON.stringify(clone);
}

function expectParseError(text: string, fragment: string): void {
  const res = parseEvalGateBundle(text);
  expect(res.ok).toBe(false);
  if (!res.ok) expect(res.error).toContain(fragment);
}

function gateOpts(root: string, exec?: EvalGateExecFn, extra: Partial<RunEvalGateOptions> = {}): RunEvalGateOptions {
  return { root, exec: exec ?? makeStubExec({}).exec, now: () => NOW, ...extra };
}

// ════════════════════════════════════════════════════════════════
// 1. 规范化哈希与完整性
// ════════════════════════════════════════════════════════════════

describe('规范化哈希与完整性校验', () => {
  test('computeEvalGateBundleHash：64 位小写 hex、键序/未知字段无关、内容与数组顺序敏感', () => {
    const payload = makePayload({ cases: [makeCase({ caseId: 'c1' }), makeCase({ caseId: 'c2', title: '用例二' })] });
    const hash = computeEvalGateBundleHash(payload);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);

    // 键序完全打乱 + 追加未知字段（嵌套对象同样处理）：哈希不变。
    const reordered: any = {
      cases: [makeCase({ caseId: 'c1' }), makeCase({ caseId: 'c2', title: '用例二' })].map((c) => {
        const o: any = {
          baselineStatus: c.baselineStatus,
          timeoutMs: c.timeoutMs,
          cwd: c.cwd,
          command: c.command,
          description: c.description,
          title: c.title,
          caseId: c.caseId,
          未知用例字段: '应当被忽略',
        };
        return o;
      }),
      baseline: {
        skipped: 0,
        error: 0,
        failed: 0,
        passed: 1,
        total: 1,
        capturedAt: payload.baseline.capturedAt,
        source: payload.baseline.source,
        runId: payload.baseline.runId,
        extraBaseline: true,
      },
      未知顶层字段: { a: 1 },
      workspaceName: payload.workspaceName,
      harnessVersion: payload.harnessVersion,
      exportedAt: payload.exportedAt,
      format: payload.format,
    };
    expect(computeEvalGateBundleHash(reordered)).toBe(hash);

    // 带 payloadHash 的完整 bundle 与去掉 payloadHash 的 payload 哈希一致（payloadHash 不参与哈希）。
    const bundle = { ...payload, payloadHash: 'f'.repeat(64) };
    expect(computeEvalGateBundleHash(bundle)).toBe(hash);

    // 任一字段变化 → 哈希变化。
    expect(computeEvalGateBundleHash(makePayload({ harnessVersion: '26.12.2' }))).not.toBe(hash);
    expect(computeEvalGateBundleHash(makePayload({ exportedAt: NOW + 1 }))).not.toBe(hash);
    expect(computeEvalGateBundleHash(makePayload({ workspaceName: '别的工作区' }))).not.toBe(hash);
    expect(
      computeEvalGateBundleHash(makePayload({ baseline: { ...payload.baseline, source: 'pinned' } }))
    ).not.toBe(hash);
    expect(computeEvalGateBundleHash(makePayload({ baseline: { ...payload.baseline, passed: 0, failed: 1 } }))).not.toBe(hash);
    const changedTitle = payload.cases.map((c, i) => (i === 1 ? { ...c, title: '改过的标题' } : c));
    expect(computeEvalGateBundleHash(makePayload({ cases: changedTitle }))).not.toBe(hash);
    // 数组顺序敏感。
    const swapped = [payload.cases[1], payload.cases[0]];
    expect(computeEvalGateBundleHash(makePayload({ cases: swapped }))).not.toBe(hash);
  });

  test('verifyEvalGateBundle：合法 true；篡改用例/基线/哈希格式均 false 且 expected 为重算值', () => {
    const bundle = makeBundle({
      baseline: { runId: 'run-1', source: 'pinned', capturedAt: NOW, total: 2, passed: 1, failed: 1, error: 0, skipped: 0 },
      cases: [makeCase({ caseId: 'c1' }), makeCase({ caseId: 'c2', baselineStatus: 'failed' })],
    });
    const ok = verifyEvalGateBundle(bundle);
    expect(ok).toEqual({ valid: true, expected: bundle.payloadHash, actual: bundle.payloadHash });

    // 篡改用例标题：actual 仍是原 hash，expected 为重算值。
    const tamperedCase: EvalGateBundle = {
      ...bundle,
      cases: bundle.cases.map((c, i) => (i === 0 ? { ...c, title: '被篡改' } : c)),
    };
    const v1 = verifyEvalGateBundle(tamperedCase);
    expect(v1.valid).toBe(false);
    expect(v1.actual).toBe(bundle.payloadHash);
    expect(v1.expected).not.toBe(bundle.payloadHash);
    expect(v1.expected).toBe(computeEvalGateBundleHash(tamperedCase));

    // 篡改基线计数（保持自洽的计数变化）。
    const tamperedBaseline: EvalGateBundle = {
      ...bundle,
      baseline: { ...bundle.baseline, passed: 2, failed: 0 },
    };
    const v2 = verifyEvalGateBundle(tamperedBaseline);
    expect(v2.valid).toBe(false);
    expect(v2.expected).not.toBe(v2.actual);

    // 仅改 payloadHash（大写/截断/空）：格式不匹配 → false。
    for (const bad of [bundle.payloadHash.toUpperCase(), bundle.payloadHash.slice(0, 63), '', 'zz' + bundle.payloadHash.slice(2)]) {
      const res = verifyEvalGateBundle({ ...bundle, payloadHash: bad });
      expect(res.valid).toBe(false);
      expect(res.actual).toBe(bad);
      expect(res.expected).toBe(bundle.payloadHash);
    }
  });
});

// ════════════════════════════════════════════════════════════════
// 2. 严格解析
// ════════════════════════════════════════════════════════════════

describe('parseEvalGateBundle 严格解析', () => {
  test('接受合法包：白名单重建字段、忽略未知字段、保持顺序；hash 不匹配不导致解析失败', () => {
    const text = mutateBundle((b) => {
      b.unknownTop = { keep: false };
      b.baseline.unknownBaseline = 'x';
      b.cases[0].unknownCase = 'x';
      b.cases[0].title = '内容被改但哈希未更新';
    });
    const res = parseEvalGateBundle(text);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const { bundle } = res;
    expect(Object.keys(bundle).sort()).toEqual(
      ['baseline', 'cases', 'exportedAt', 'format', 'harnessVersion', 'payloadHash', 'workspaceName'].sort()
    );
    expect(Object.keys(bundle.baseline).sort()).toEqual(
      ['capturedAt', 'error', 'failed', 'passed', 'runId', 'skipped', 'source', 'total'].sort()
    );
    expect(Object.keys(bundle.cases[0]).sort()).toEqual(
      ['baselineStatus', 'caseId', 'command', 'cwd', 'description', 'timeoutMs', 'title'].sort()
    );
    expect(bundle.format).toBe(EVAL_GATE_BUNDLE_FORMAT);
    expect(bundle.cases[0].title).toBe('内容被改但哈希未更新');
    expect((bundle as any).unknownTop).toBeUndefined();
    expect((bundle.cases[0] as any).unknownCase).toBeUndefined();
    // 解析不比对 hash；verify 才会发现不匹配。
    const verify = verifyEvalGateBundle(bundle);
    expect(verify.valid).toBe(false);
    expect(verify.actual).toBe(bundle.payloadHash);
    expect(verify.expected).not.toBe(bundle.payloadHash);

    // 合法边界：cwd='.'、空 description、baselineStatus=null、timeoutMs 边界 5000/600000 均可解析。
    const okText = mutateBundle((b) => {
      b.cases = [
        { ...b.cases[0], description: '', baselineStatus: null, timeoutMs: 5000 },
        { ...b.cases[0], caseId: 'c2', cwd: './sub/inner', baselineStatus: 'error', timeoutMs: 600000, title: 'c2' },
        { ...b.cases[0], caseId: 'c3', cwd: 'a..b', baselineStatus: 'skipped', timeoutMs: 5001, title: 'c3' },
      ];
    });
    const res2 = parseEvalGateBundle(okText);
    expect(res2.ok).toBe(true);
    if (res2.ok) {
      expect(res2.bundle.cases.map((c) => c.caseId)).toEqual(['c1', 'c2', 'c3']);
      expect(res2.bundle.cases[0]).toMatchObject({ description: '', baselineStatus: null, timeoutMs: 5000 });
      expect(res2.bundle.cases[1]).toMatchObject({ cwd: './sub/inner', baselineStatus: 'error', timeoutMs: 600000 });
    }
    // 顺序不被重排。
    const reversed = mutateBundle((b) => {
      b.cases = [
        { ...b.cases[0], caseId: 'z-last', title: 'z' },
        { ...b.cases[0], caseId: 'a-first', title: 'a' },
      ];
    });
    const res3 = parseEvalGateBundle(reversed);
    expect(res3.ok).toBe(true);
    if (res3.ok) expect(res3.bundle.cases.map((c) => c.caseId)).toEqual(['z-last', 'a-first']);
  });

  test('非 JSON / 非对象 / 错误 format / payloadHash 格式 / exportedAt / 顶层文本字段', () => {
    expectParseError('not json {', '门禁包不是有效的 JSON');
    expectParseError('', '门禁包不是有效的 JSON');
    expect((parseEvalGateBundle(null as any) as any).ok).toBe(false);
    expectParseError('[]', '顶层必须是 JSON 对象');
    expectParseError('"text"', '顶层必须是 JSON 对象');
    expectParseError('123', '顶层必须是 JSON 对象');

    expectParseError(mutateBundle((b) => (b.format = 'starup.eval-gate/v2')), 'format 必须是 starup.eval-gate/v1');
    expectParseError(mutateBundle((b) => delete b.format), 'format 必须是 starup.eval-gate/v1');

    // payloadHash：缺失 / 非字符串 / 大写 / 长度不对 / 非 hex。
    expectParseError(mutateBundle((b) => delete b.payloadHash), 'payloadHash 必须是 64 位小写十六进制字符串');
    expectParseError(mutateBundle((b) => (b.payloadHash = 123)), 'payloadHash 必须是 64 位小写十六进制字符串');
    expectParseError(mutateBundle((b) => (b.payloadHash = SAMPLE_HASH.toUpperCase())), 'payloadHash 必须是 64 位小写十六进制字符串');
    expectParseError(mutateBundle((b) => (b.payloadHash = SAMPLE_HASH.slice(0, 63))), 'payloadHash 必须是 64 位小写十六进制字符串');
    expectParseError(mutateBundle((b) => (b.payloadHash = 'g'.repeat(64))), 'payloadHash 必须是 64 位小写十六进制字符串');

    // exportedAt：有限正整数。
    for (const bad of [0, -1, 1.5, '1700000000000']) {
      expectParseError(mutateBundle((b) => (b.exportedAt = bad)), 'exportedAt 必须是正整数毫秒时间戳');
    }
    expectParseError(mutateBundle((b) => delete b.exportedAt), 'exportedAt 必须是正整数毫秒时间戳');

    // harnessVersion：非空字符串 ≤40。
    expectParseError(mutateBundle((b) => delete b.harnessVersion), 'harnessVersion 必须是字符串');
    expectParseError(mutateBundle((b) => (b.harnessVersion = '   ')), 'harnessVersion 不能为空');
    expectParseError(mutateBundle((b) => (b.harnessVersion = 26)), 'harnessVersion 必须是字符串');
    expectParseError(mutateBundle((b) => (b.harnessVersion = 'v'.repeat(41))), 'harnessVersion 过长（最多 40 字符）');
    // workspaceName：非空字符串 ≤200。
    expectParseError(mutateBundle((b) => delete b.workspaceName), 'workspaceName 必须是字符串');
    expectParseError(mutateBundle((b) => (b.workspaceName = '')), 'workspaceName 不能为空');
    expectParseError(mutateBundle((b) => (b.workspaceName = 'w'.repeat(201))), 'workspaceName 过长（最多 200 字符）');
  });

  test('baseline 校验：字段类型/范围、来源、计数自洽', () => {
    expectParseError(mutateBundle((b) => delete b.baseline), 'baseline 必须是对象');
    expectParseError(mutateBundle((b) => (b.baseline = [])), 'baseline 必须是对象');
    expectParseError(mutateBundle((b) => delete b.baseline.runId), 'baseline.runId 必须是字符串');
    expectParseError(mutateBundle((b) => (b.baseline.runId = '  ')), 'baseline.runId 不能为空');
    expectParseError(mutateBundle((b) => (b.baseline.runId = 'r'.repeat(201))), 'baseline.runId 过长（最多 200 字符）');

    for (const bad of ['none', 'explicit2', '', null, 1]) {
      expectParseError(mutateBundle((b) => (b.baseline.source = bad)), "baseline.source 必须是 'pinned' | 'previous' | 'explicit'");
    }
    for (const bad of [-1, -0.5, '1000', null]) {
      expectParseError(mutateBundle((b) => (b.baseline.capturedAt = bad)), 'baseline.capturedAt 必须是非负有限数字');
    }
    expectParseError(mutateBundle((b) => delete b.baseline.capturedAt), 'baseline.capturedAt 必须是非负有限数字');
    // capturedAt 允许 0。
    expect(parseEvalGateBundle(mutateBundle((b) => (b.baseline.capturedAt = 0))).ok).toBe(true);

    for (const field of ['total', 'passed', 'failed', 'error', 'skipped']) {
      if (field !== 'total') {
        expectParseError(
          mutateBundle((b) => (b.baseline[field] = -1)),
          `baseline.${field} 必须是非负整数`
        );
      }
      expectParseError(
        mutateBundle((b) => (b.baseline[field] = 0.5)),
        `baseline.${field} 必须是非负整数`
      );
      expectParseError(
        mutateBundle((b) => (b.baseline[field] = '1')),
        `baseline.${field} 必须是非负整数`
      );
    }
    // 计数自洽：total 必须等于 passed+failed+error+skipped。
    expectParseError(
      mutateBundle((b) => {
        b.baseline.total = 2;
      }),
      'baseline 计数不一致'
    );
    expectParseError(
      mutateBundle((b) => {
        b.baseline.passed = 2;
        b.baseline.failed = 1;
        b.baseline.total = 2;
      }),
      'baseline 计数不一致'
    );
    // 合法计数组合：total=5 = 1+1+1+2。
    const ok = parseEvalGateBundle(
      mutateBundle((b) => {
        b.baseline = { runId: 'r-ok', source: 'previous', capturedAt: 1, total: 5, passed: 1, failed: 1, error: 1, skipped: 2 };
      })
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.bundle.baseline).toEqual({ runId: 'r-ok', source: 'previous', capturedAt: 1, total: 5, passed: 1, failed: 1, error: 1, skipped: 2 });
    }
  });

  test('cases 数量与字段：非数组/空/超上限/重复 caseId/超长/缺字段', () => {
    expectParseError(mutateBundle((b) => delete b.cases), 'cases 必须是数组');
    expectParseError(mutateBundle((b) => (b.cases = {})), 'cases 必须是数组');
    expectParseError(mutateBundle((b) => (b.cases = [])), 'cases 不能为空（至少 1 条用例）');
    expectParseError(mutateBundle((b) => (b.cases = 'x')), 'cases 必须是数组');

    // 200 条合法；201 条拒绝。
    const many = Array.from({ length: MAX_EVAL_BUNDLE_CASES }, (_, i) => ({
      ...makeCase({ caseId: `c${i}`, title: `用例 ${i}` }),
      baselineStatus: i % 2 === 0 ? 'passed' : null,
    }));
    const ok200 = parseEvalGateBundle(mutateBundle((b) => (b.cases = many)));
    expect(ok200.ok).toBe(true);
    if (ok200.ok) expect(ok200.bundle.cases).toHaveLength(200);
    const tooMany = [...many, { ...many[0], caseId: 'c-extra' }];
    expectParseError(mutateBundle((b) => (b.cases = tooMany)), 'cases 超过上限（最多 200 条）');

    expectParseError(mutateBundle((b) => (b.cases = [null])), 'cases[0] 必须是对象');
    expectParseError(mutateBundle((b) => (b.cases = [['x']])), 'cases[0] 必须是对象');
    expectParseError(
      mutateBundle((b) => {
        b.cases = [{ ...b.cases[0], caseId: 'same' }, { ...b.cases[0], caseId: 'same' }];
      }),
      'cases[1].caseId 重复：same'
    );

    // caseId
    expectParseError(mutateBundle((b) => delete b.cases[0].caseId), 'cases[0].caseId 必须是字符串');
    expectParseError(mutateBundle((b) => (b.cases[0].caseId = '  ')), 'cases[0].caseId 不能为空');
    expectParseError(mutateBundle((b) => (b.cases[0].caseId = 'c'.repeat(121))), 'cases[0].caseId 过长（最多 120 字符）');
    // title
    expectParseError(mutateBundle((b) => delete b.cases[0].title), 'cases[0].title 必须是字符串');
    expectParseError(mutateBundle((b) => (b.cases[0].title = '')), 'cases[0].title 不能为空');
    expectParseError(mutateBundle((b) => (b.cases[0].title = 't'.repeat(121))), 'cases[0].title 过长（最多 120 字符）');
    // description：必须存在且是字符串，可为空，≤2000。
    expectParseError(mutateBundle((b) => delete b.cases[0].description), 'cases[0].description 必须是字符串');
    expectParseError(mutateBundle((b) => (b.cases[0].description = null)), 'cases[0].description 必须是字符串');
    expectParseError(mutateBundle((b) => (b.cases[0].description = 123)), 'cases[0].description 必须是字符串');
    expectParseError(mutateBundle((b) => (b.cases[0].description = 'd'.repeat(2001))), 'cases[0].description 过长（最多 2000 字符）');
    // command：非空 ≤2000；保留原字符串（不 trim）。
    expectParseError(mutateBundle((b) => delete b.cases[0].command), 'cases[0].command 必须是字符串');
    expectParseError(mutateBundle((b) => (b.cases[0].command = '   ')), 'cases[0].command 不能为空');
    expectParseError(mutateBundle((b) => (b.cases[0].command = 'c'.repeat(2001))), 'cases[0].command 过长（最多 2000 字符）');
    const keepCommand = parseEvalGateBundle(mutateBundle((b) => (b.cases[0].command = '  node -e "x"  ')));
    expect(keepCommand.ok).toBe(true);
    if (keepCommand.ok) expect(keepCommand.bundle.cases[0].command).toBe('  node -e "x"  ');
  });

  test('cwd 安全校验：拒绝绝对路径/盘符/前导斜杠/NUL/.. 段，允许 . 与普通相对路径', () => {
    const badCwds: Array<[any, string]> = [
      ['/etc/passwd', 'cases[0].cwd 必须是工作区内的相对路径'],
      ['\\Windows\\System32', 'cases[0].cwd 必须是工作区内的相对路径'],
      ['C:foo', 'cases[0].cwd 必须是工作区内的相对路径'],
      ['C:\\repo', 'cases[0].cwd 必须是工作区内的相对路径'],
      ['D:/repo', 'cases[0].cwd 必须是工作区内的相对路径'],
      ['..', 'cases[0].cwd 不能越出工作区（不允许 ..）'],
      ['sub/../../x', 'cases[0].cwd 不能越出工作区（不允许 ..）'],
      ['sub\\..\\x', 'cases[0].cwd 不能越出工作区（不允许 ..）'],
      ['a/..', 'cases[0].cwd 不能越出工作区（不允许 ..）'],
      ['a\0b', 'cases[0].cwd 不能包含空字符'],
      ['', 'cases[0].cwd 不能为空'],
      ['   ', 'cases[0].cwd 不能为空'],
      [null, 'cases[0].cwd 必须是字符串'],
      [123, 'cases[0].cwd 必须是字符串'],
    ];
    for (const [cwd, fragment] of badCwds) {
      expectParseError(mutateBundle((b) => (b.cases[0].cwd = cwd)), fragment);
    }
    expectParseError(mutateBundle((b) => delete b.cases[0].cwd), 'cases[0].cwd 必须是字符串');
    expectParseError(mutateBundle((b) => (b.cases[0].cwd = 'a/'.repeat(250) + 'b')), 'cases[0].cwd 过长（最多 500 字符）');

    for (const okCwd of ['.', 'sub', 'sub/inner', './sub', 'sub\\inner', 'a..b', 'sub/./x']) {
      const res = parseEvalGateBundle(mutateBundle((b) => (b.cases[0].cwd = okCwd)));
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.bundle.cases[0].cwd).toBe(okCwd);
    }
    // 前后空白被去掉。
    const trimmed = parseEvalGateBundle(mutateBundle((b) => (b.cases[0].cwd = '  sub/inner  ')));
    expect(trimmed.ok).toBe(true);
    if (trimmed.ok) expect(trimmed.bundle.cases[0].cwd).toBe('sub/inner');
  });

  test('timeoutMs 严格 5000..600000 整数（不钳制）；baselineStatus 仅 null 或四种状态', () => {
    for (const [bad, fragment] of [
      [4999, 'cases[0].timeoutMs 超出允许范围（5000..600000 毫秒）'],
      [600001, 'cases[0].timeoutMs 超出允许范围（5000..600000 毫秒）'],
      [0, 'cases[0].timeoutMs 超出允许范围（5000..600000 毫秒）'],
      [-100, 'cases[0].timeoutMs 超出允许范围（5000..600000 毫秒）'],
      [120000.5, 'cases[0].timeoutMs 必须是整数（毫秒）'],
      ['120000', 'cases[0].timeoutMs 必须是整数（毫秒）'],
      [null, 'cases[0].timeoutMs 必须是整数（毫秒）'],
    ] as Array<[any, string]>) {
      expectParseError(mutateBundle((b) => (b.cases[0].timeoutMs = bad)), fragment);
    }
    expectParseError(mutateBundle((b) => delete b.cases[0].timeoutMs), 'cases[0].timeoutMs 必须是整数（毫秒）');
    for (const okTimeout of [5000, 5001, 600000]) {
      expect(parseEvalGateBundle(mutateBundle((b) => (b.cases[0].timeoutMs = okTimeout))).ok).toBe(true);
    }

    expectParseError(mutateBundle((b) => (b.cases[0].baselineStatus = 'unknown')), 'baselineStatus 必须是 null 或 passed|failed|error|skipped');
    expectParseError(mutateBundle((b) => (b.cases[0].baselineStatus = 'PASSED')), 'baselineStatus 必须是 null 或 passed|failed|error|skipped');
    expectParseError(mutateBundle((b) => (b.cases[0].baselineStatus = 'new')), 'baselineStatus 必须是 null 或 passed|failed|error|skipped');
    expectParseError(mutateBundle((b) => delete b.cases[0].baselineStatus), 'baselineStatus 必须是 null 或 passed|failed|error|skipped');
    for (const okStatus of [null, 'passed', 'failed', 'error', 'skipped']) {
      const res = parseEvalGateBundle(mutateBundle((b) => (b.cases[0].baselineStatus = okStatus)));
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.bundle.cases[0].baselineStatus).toBe(okStatus);
    }
  });

  test('parse → verify 往返：合法导出包（自洽哈希）解析后 verify 通过', () => {
    const bundle = makeBundle();
    const text = JSON.stringify(bundle, null, 2);
    const res = parseEvalGateBundle(text);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(verifyEvalGateBundle(res.bundle)).toEqual({
      valid: true,
      expected: bundle.payloadHash,
      actual: bundle.payloadHash,
    });
    expect(res.bundle).toEqual(bundle);
    // 篡改哈希本身：解析仍成功（格式合法），verify 失败。
    expectParseErrorFree(mutateBundle((b) => (b.payloadHash = '0'.repeat(64))));
  });
});

function expectParseErrorFree(text: string): void {
  const res = parseEvalGateBundle(text);
  expect(res.ok).toBe(true);
  if (res.ok) expect(verifyEvalGateBundle(res.bundle).valid).toBe(false);
}

// ════════════════════════════════════════════════════════════════
// 3. 构建门禁包
// ════════════════════════════════════════════════════════════════

describe('buildEvalGateBundle 构建', () => {
  let tmp = '';
  let root = '';
  let store: WebStore;
  let wsId = '';
  let clock = NOW;

  beforeEach(() => {
    const wd = mkWorkDir('gate-build');
    tmp = wd.tmp;
    root = wd.root;
    store = freshStore('gate-build');
    wsId = makeWorkspace(store, root, 'ws-gate');
    clock = NOW;
  });

  afterEach(() => {
    rmQuiet(tmp);
  });

  function mkSvc(behavior: Record<string, (opts: any) => ControlledExecResult | Promise<ControlledExecResult>> = {}) {
    const stub = makeStubExec(behavior);
    const svc = new EvalService(store, { exec: stub.exec, now: () => clock });
    return { svc, stub };
  }

  async function createAt(svc: EvalService, opts: Partial<EvalCaseCreateInput> & { title: string; command: string }) {
    clock += 1;
    return svc.createCase({ workspaceId: wsId, ...opts } as EvalCaseCreateInput);
  }

  test('无 pinned 用最近 completed（previous）导出：字段完整、哈希可验证、停用不进入、新用例 baselineStatus=null、不改变既有数据', async () => {
    const { svc } = mkSvc({
      'cmd:fail': () => makeResult('failed', { exitCode: 4, stdout: '', stderr: 'bad' }),
    });
    const c1 = await createAt(svc, { title: '用例 A', command: 'cmd:pass', description: '说明 A', cwd: 'sub', timeoutMs: 9000 });
    const c2 = await createAt(svc, { title: '用例 B', command: 'cmd:fail', description: '说明 B' });

    clock = NOW + 10;
    const started = await svc.startRun({ workspaceId: wsId });
    clock = NOW + 100;
    const run1 = await svc.waitForRun(started.runId);
    expect(run1.status).toBe('completed');
    expect(run1).toMatchObject({ total: 2, passed: 1, failed: 1, error: 0, skipped: 0 });

    // 基线之后：新增启用用例 c3，新增后停用 c4。
    const c3 = await createAt(svc, { title: '新启用用例 C', command: 'cmd:pass', description: '', timeoutMs: 5000 });
    const c4 = await createAt(svc, { title: '停用用例 D', command: 'cmd:pass' });
    await svc.updateCase(c4.id, { enabled: false });

    const beforeRecords = store.listEvalCaseRecords(wsId);
    const beforeItems = store.listEvalRunItems(run1.id);
    const beforeRun = store.getEvalRunSummary(run1.id);

    const exportedAt = NOW + 5000;
    const bundle = buildEvalGateBundle(store, wsId, { now: exportedAt, harnessVersion: '26.12.9' });

    expect(bundle.format).toBe('starup.eval-gate/v1');
    expect(bundle.exportedAt).toBe(exportedAt);
    expect(bundle.harnessVersion).toBe('26.12.9');
    expect(bundle.workspaceName).toBe('评测工作区 ws-gate');
    expect(bundle.payloadHash).toMatch(/^[0-9a-f]{64}$/);
    expect(bundle.baseline).toEqual({
      runId: run1.id,
      source: 'previous',
      capturedAt: run1.endedAt,
      total: 2,
      passed: 1,
      failed: 1,
      error: 0,
      skipped: 0,
    });
    expect(bundle.cases).toEqual([
      { caseId: c1.id, title: '用例 A', description: '说明 A', command: 'cmd:pass', cwd: 'sub', timeoutMs: 9000, baselineStatus: 'passed' },
      { caseId: c2.id, title: '用例 B', description: '说明 B', command: 'cmd:fail', cwd: '.', timeoutMs: 120000, baselineStatus: 'failed' },
      { caseId: c3.id, title: '新启用用例 C', description: '', command: 'cmd:pass', cwd: '.', timeoutMs: 5000, baselineStatus: null },
    ]);
    // 停用用例 c4 不进入包；顺序即用例创建顺序。
    expect(bundle.cases.map((c) => c.caseId)).not.toContain(c4.id);

    // 哈希自洽：包内 payloadHash 可用 verify 验证；去掉 payloadHash 重算一致；解析往返通过。
    expect(verifyEvalGateBundle(bundle)).toEqual({ valid: true, expected: bundle.payloadHash, actual: bundle.payloadHash });
    expect(computeEvalGateBundleHash(bundle)).toBe(bundle.payloadHash);
    const parsed = parseEvalGateBundle(JSON.stringify(bundle));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.bundle).toEqual(bundle);

    // 只读：既有用例/运行/item 均未被修改。
    expect(store.listEvalCaseRecords(wsId)).toEqual(beforeRecords);
    expect(store.listEvalRunItems(run1.id)).toEqual(beforeItems);
    expect(store.getEvalRunSummary(run1.id)).toEqual(beforeRun);

    // 默认参数：不传 now/harnessVersion 时 exportedAt 为当前时间、harnessVersion 为包版本。
    const before = Date.now();
    const def = buildEvalGateBundle(store, wsId);
    expect(def.exportedAt).toBeGreaterThanOrEqual(before);
    expect(def.exportedAt).toBeLessThanOrEqual(Date.now());
    expect(def.harnessVersion).toBe(readHarnessVersion());
    expect(verifyEvalGateBundle(def).valid).toBe(true);
  });

  test('pinned 基线优先于最近 completed；显式 runId → explicit；清 pinned 后回退 previous', async () => {
    let failMode = false;
    const { svc } = mkSvc({
      'cmd:x': () => (failMode ? makeResult('failed', { exitCode: 1, stdout: '', stderr: 'fail-mode' }) : makeResult('passed', { stdout: 'ok-mode' })),
    });
    const c1 = await createAt(svc, { title: '同一用例', command: 'cmd:x' });

    clock = NOW + 10;
    const s1 = await svc.startRun({ workspaceId: wsId });
    clock = NOW + 50;
    const run1 = await svc.waitForRun(s1.runId);

    failMode = true;
    clock = NOW + 100;
    const s2 = await svc.startRun({ workspaceId: wsId });
    clock = NOW + 150;
    const run2 = await svc.waitForRun(s2.runId);
    expect(run2).toMatchObject({ status: 'completed', passed: 0, failed: 1, verdict: 'blocked', baselineRunId: run1.id, baselineSource: 'previous' });

    // 未 pin：默认用最近 completed（run2）。
    const prev = buildEvalGateBundle(store, wsId, { now: NOW + 500 });
    expect(prev.baseline).toMatchObject({ runId: run2.id, source: 'previous', total: 1, passed: 0, failed: 1 });
    expect(prev.cases[0]).toMatchObject({ caseId: c1.id, baselineStatus: 'failed' });

    // pin run1：pinned 优先，即使 run2 更新。
    setEvalBaseline(store, wsId, run1.id, NOW + 600);
    const pinned = buildEvalGateBundle(store, wsId, { now: NOW + 700 });
    expect(pinned.baseline).toMatchObject({ runId: run1.id, source: 'pinned', total: 1, passed: 1, failed: 0 });
    expect(pinned.cases[0]).toMatchObject({ caseId: c1.id, baselineStatus: 'passed' });
    expect(verifyEvalGateBundle(pinned).valid).toBe(true);

    // 显式 runId（run2）：source=explicit，忽略 pinned。
    const explicit = buildEvalGateBundle(store, wsId, { runId: run2.id, now: NOW + 800 });
    expect(explicit.baseline).toMatchObject({ runId: run2.id, source: 'explicit', passed: 0, failed: 1 });
    expect(explicit.cases[0]).toMatchObject({ baselineStatus: 'failed' });
    expect(explicit.payloadHash).not.toBe(pinned.payloadHash);

    // 显式 runId 带首尾空白也按 runId 处理；纯空白按未传处理。
    const trimmed = buildEvalGateBundle(store, wsId, { runId: `  ${run1.id}  `, now: NOW + 850 });
    expect(trimmed.baseline).toMatchObject({ runId: run1.id, source: 'explicit' });

    // 清 pinned 后回退 previous（最近 completed = run2）。
    clearEvalBaseline(store, wsId);
    const back = buildEvalGateBundle(store, wsId, { now: NOW + 900 });
    expect(back.baseline).toMatchObject({ runId: run2.id, source: 'previous' });
    expect(back.cases[0]).toMatchObject({ baselineStatus: 'failed' });
  });

  test('错误路径：工作区不存在、无基线、显式 runId 不存在/跨工作区/未完成、没有启用用例、超过 200 条', async () => {
    const gate = deferred();
    const { svc } = mkSvc({
      'cmd:gated': async () => {
        await gate.promise;
        return makeResult('passed');
      },
    });

    // 工作区不存在。
    expect(() => buildEvalGateBundle(store, 'no-such-ws')).toThrow(NotFoundError);
    expect(() => buildEvalGateBundle(store, 'no-such-ws')).toThrow(/工作区不存在/);

    // 有启用用例但尚无 completed 运行 → 无基线 400。
    const c1 = await createAt(svc, { title: '用例一', command: 'cmd:pass' });
    expect(() => buildEvalGateBundle(store, wsId)).toThrow(BadRequestError);
    expect(() => buildEvalGateBundle(store, wsId)).toThrow(/尚无已完成的基线运行，无法生成 CI 门禁包/);

    // 完成 run1（cmd:pass）成为基线。
    clock = NOW + 10;
    const s1 = await svc.startRun({ workspaceId: wsId });
    clock = NOW + 20;
    const run1 = await svc.waitForRun(s1.runId);
    expect(run1.status).toBe('completed');

    // 显式 runId 不存在 → 404。
    expect(() => buildEvalGateBundle(store, wsId, { runId: 'run-nope' })).toThrow(NotFoundError);
    expect(() => buildEvalGateBundle(store, wsId, { runId: 'run-nope' })).toThrow(/基线运行不存在/);

    // 空白 runId 视为未传 → 走默认（previous）。
    const blank = buildEvalGateBundle(store, wsId, { runId: '   ', now: NOW + 30 });
    expect(blank.baseline).toMatchObject({ runId: run1.id, source: 'previous' });
    expect(blank.baseline.source).not.toBe('explicit');

    // 跨工作区 runId → 404（不能借用别的工作区的运行）。
    const wd2 = mkWorkDir('gate-build-other');
    const wsB = makeWorkspace(store, wd2.root, 'ws-gate-other');
    clock += 1;
    await svc.createCase({ workspaceId: wsB, title: '别的工作区用例', command: 'cmd:pass' } as EvalCaseCreateInput);
    clock = NOW + 40;
    const sB = await svc.startRun({ workspaceId: wsB });
    clock = NOW + 50;
    const runB = await svc.waitForRun(sB.runId);
    expect(runB.status).toBe('completed');
    expect(() => buildEvalGateBundle(store, wsId, { runId: runB.id })).toThrow(NotFoundError);
    expect(() => buildEvalGateBundle(store, wsId, { runId: runB.id })).toThrow(/基线运行不存在/);
    rmQuiet(wd2.tmp);

    // 未完成运行：新建 cmd:gated 用例并启动一轮，在放行前用其 runId 显式导出 → 400。
    await createAt(svc, { title: '运行中用例', command: 'cmd:gated', timeoutMs: 9000 });
    clock = NOW + 60;
    const s2 = await svc.startRun({ workspaceId: wsId });
    expect(() => buildEvalGateBundle(store, wsId, { runId: s2.runId })).toThrow(BadRequestError);
    expect(() => buildEvalGateBundle(store, wsId, { runId: s2.runId })).toThrow(/只能将已完成的评测运行导出为 CI 门禁包/);
    // 未指定 runId 时默认基线仍是已完成的 run1（不受运行中影响）。
    const during = buildEvalGateBundle(store, wsId, { now: NOW + 65 });
    expect(during.baseline.runId).toBe(run1.id);
    expect(during.baseline.source).toBe('previous');
    gate.resolve();
    clock = NOW + 70;
    const run2 = await svc.waitForRun(s2.runId);
    expect(run2.status).toBe('completed');

    // 没有启用用例 → 400。
    await svc.updateCase(c1.id, { enabled: false });
    const records = store.listEvalCaseRecords(wsId);
    for (const rec of records) {
      if (rec.enabled) await svc.updateCase(rec.id, { enabled: false });
    }
    expect(() => buildEvalGateBundle(store, wsId)).toThrow(BadRequestError);
    expect(() => buildEvalGateBundle(store, wsId)).toThrow(/没有启用的评测用例，无法生成 CI 门禁包/);

    // 超过 200 条启用用例 → 400；恰好 200 条 → 可导出且可解析。
    const wd3 = mkWorkDir('gate-build-many');
    const wsBig = makeWorkspace(store, wd3.root, 'ws-gate-many');
    clock += 1;
    const first = await svc.createCase({ workspaceId: wsBig, title: '基线用例', command: 'cmd:pass' } as EvalCaseCreateInput);
    clock = NOW + 80;
    const sBig = await svc.startRun({ workspaceId: wsBig });
    clock = NOW + 90;
    const runBig = await svc.waitForRun(sBig.runId);
    expect(runBig.status).toBe('completed');
    for (let i = 0; i < MAX_EVAL_BUNDLE_CASES; i += 1) {
      await svc.createCase({ workspaceId: wsBig, title: `批量用例 ${i}`, command: 'cmd:pass' } as EvalCaseCreateInput);
    }
    // 1 条基线用例 + 200 条新增 = 201 条启用 → 拒绝。
    expect(store.listEvalCaseRecords(wsBig).filter((c) => c.enabled)).toHaveLength(201);
    expect(() => buildEvalGateBundle(store, wsBig)).toThrow(BadRequestError);
    expect(() => buildEvalGateBundle(store, wsBig)).toThrow(/启用的评测用例超过上限（最多 200 条）/);

    // 停用基线用例 → 恰好 200 条启用；可导出，基线里没有它们 → baselineStatus 全为 null。
    await svc.updateCase(first.id, { enabled: false });
    const boundary = buildEvalGateBundle(store, wsBig, { now: NOW + 999 });
    expect(boundary.cases).toHaveLength(200);
    expect(boundary.cases.every((c) => c.baselineStatus === null)).toBe(true);
    expect(boundary.baseline.runId).toBe(runBig.id);
    expect(boundary.baseline.source).toBe('previous');
    expect(verifyEvalGateBundle(boundary).valid).toBe(true);
    const parsedBoundary = parseEvalGateBundle(JSON.stringify(boundary));
    expect(parsedBoundary.ok).toBe(true);
    if (parsedBoundary.ok) expect(parsedBoundary.bundle.cases).toHaveLength(200);
    rmQuiet(wd3.tmp);
  });
});

// ════════════════════════════════════════════════════════════════
// 4. 无头执行
// ════════════════════════════════════════════════════════════════

describe('runEvalGateBundle 无头执行', () => {
  test('全通过 → pass / exitCode 0：报告字段、totals、items、exec 参数与输出摘录', async () => {
    const { tmp, root } = mkWorkDir('gate-pass');
    try {
      const bundle = makeBundle({
        cases: [
          makeCase({
            caseId: 'c-pass',
            title: '通过用例',
            description: '输出检查',
            command: 'cmd:pass',
            cwd: 'sub/inner',
            timeoutMs: 9000,
            baselineStatus: 'passed',
          }),
        ],
      });
      const stub = makeStubExec({
        'cmd:pass': () => makeResult('passed', { stdout: 'ok-out', stderr: 'warn-err', durationMs: 37 }),
      });
      const report = await runEvalGateBundle(bundle, gateOpts(root, stub.exec));

      expect(report.format).toBe('starup.eval-gate-report/v1');
      expect(report.format).toBe(EVAL_GATE_REPORT_FORMAT);
      expect(report.bundleFormat).toBe(bundle.format);
      expect(report.bundlePayloadHash).toBe(bundle.payloadHash);
      expect(report.startedAt).toBe(NOW);
      expect(report.generatedAt).toBe(NOW);
      expect(report.durationMs).toBe(0);
      expect(report.harnessVersion).toBe(bundle.harnessVersion);
      expect(report.cliVersion).toBe(readHarnessVersion());
      expect(report.cliVersion.length).toBeGreaterThan(0);
      expect(report.environment).toEqual({ platform: process.platform, arch: process.arch, node: process.version });
      expect(report.baseline).toEqual(bundle.baseline);
      expect(report.baseline).not.toBe(bundle.baseline);
      expect(report.policy).toEqual({ minPassRate: null });
      expect(report.verdict).toBe('pass');
      expect(report.verdictReason).toContain('无回归');
      expect(report.exitCode).toBe(0);
      expect(report.error).toBeNull();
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
        caseId: 'c-pass',
        title: '通过用例',
        command: 'cmd:pass',
        cwd: 'sub/inner',
        status: 'passed',
        exitCode: 0,
        durationMs: 37,
        error: null,
        baselineStatus: 'passed',
        delta: 'same',
        position: 0,
        timeoutMs: 9000,
      });
      expect(report.items[0].outputExcerpt).toContain('ok-out');
      expect(report.items[0].outputExcerpt).toContain('warn-err');

      // exec 收到：工作区真实路径 cwd、快照 timeoutMs、maxOutput 16000、固定 local 策略（不读用户设置）。
      expect(stub.calls).toHaveLength(1);
      expect(stub.calls[0]).toMatchObject({ command: 'cmd:pass', timeoutMs: 9000, maxOutput: 16000 });
      expect(stub.calls[0].cwd).toBe(fs.realpathSync.native(path.join(root, 'sub', 'inner')));
      expect(stub.calls[0].policy).toEqual({ backend: 'local', dockerImage: DEFAULT_DOCKER_IMAGE, envPassthrough: [] });
    } finally {
      rmQuiet(tmp);
    }
  });

  test('既有未修复失败保持 same 不阻断 → pass（即使 passRate 为 0）', async () => {
    const { tmp, root } = mkWorkDir('gate-same');
    try {
      const bundle = makeBundle({
        baseline: { runId: 'run-base', source: 'previous', capturedAt: NOW, total: 2, passed: 0, failed: 2, error: 0, skipped: 0 },
        cases: [
          makeCase({ caseId: 'c-fail', title: '既有失败', command: 'cmd:fail', baselineStatus: 'failed' }),
          makeCase({ caseId: 'c-err', title: '既有错误', command: 'cmd:err', baselineStatus: 'error' }),
        ],
      });
      const stub = makeStubExec({
        'cmd:fail': () => makeResult('failed', { exitCode: 7, stdout: 'out', stderr: 'bad-err', durationMs: 12 }),
        'cmd:err': () => makeResult('error', { stdout: '', stderr: '', durationMs: 8 }),
      });
      const report = await runEvalGateBundle(bundle, gateOpts(root, stub.exec));
      expect(report.verdict).toBe('pass');
      expect(report.exitCode).toBe(0);
      expect(report.verdictReason).toContain('无回归');
      expect(report.totals).toMatchObject({
        total: 2,
        passed: 0,
        failed: 1,
        error: 1,
        skipped: 0,
        regressions: 0,
        fixed: 0,
        same: 2,
        newCases: 0,
        passRate: 0,
        minPassRateMet: null,
      });
      expect(report.items[0]).toMatchObject({ status: 'failed', exitCode: 7, delta: 'same', baselineStatus: 'failed' });
      expect(report.items[0].error).toBe('命令以退出码 7 结束');
      expect(report.items[0].outputExcerpt).toContain('bad-err');
      expect(report.items[1]).toMatchObject({ status: 'error', exitCode: null, delta: 'same' });
      expect(report.items[1].error).toBe('命令执行失败且未返回退出码');
    } finally {
      rmQuiet(tmp);
    }
  });

  test('基线通过本次失败 → regression/blocked/exitCode 1；基线失败本次通过 → fixed；基线未包含 → new', async () => {
    const { tmp, root } = mkWorkDir('gate-delta');
    try {
      const bundle = makeBundle({
        baseline: { runId: 'run-base', source: 'previous', capturedAt: NOW, total: 2, passed: 1, failed: 1, error: 0, skipped: 0 },
        cases: [
          makeCase({ caseId: 'c-reg', title: '回退用例', command: 'cmd:reg', baselineStatus: 'passed' }),
          makeCase({ caseId: 'c-fix', title: '修复用例', command: 'cmd:fix', baselineStatus: 'failed' }),
          makeCase({ caseId: 'c-new', title: '新增用例', command: 'cmd:new', baselineStatus: null }),
        ],
      });
      const stub = makeStubExec({
        'cmd:reg': () => makeResult('failed', { exitCode: 3, stdout: '', stderr: 'reg-err' }),
        'cmd:fix': () => makeResult('passed', { stdout: 'fixed' }),
        'cmd:new': () => makeResult('passed', { stdout: 'new ok' }),
      });
      const report = await runEvalGateBundle(bundle, gateOpts(root, stub.exec));
      expect(report.verdict).toBe('blocked');
      expect(report.exitCode).toBe(1);
      expect(EVAL_GATE_EXIT_CODES.blocked).toBe(1);
      expect(report.verdictReason).toContain('检测到 1 个回归');
      expect(report.verdictReason).toContain('回退用例');
      expect(report.totals).toMatchObject({
        total: 3,
        passed: 2,
        failed: 1,
        error: 0,
        skipped: 0,
        regressions: 1,
        fixed: 1,
        same: 0,
        newCases: 1,
        passRate: 2 / 3,
        minPassRateMet: null,
      });
      expect(report.items.map((i) => i.delta)).toEqual(['regression', 'fixed', 'new']);
      expect(report.items[0]).toMatchObject({ status: 'failed', exitCode: 3, error: '命令以退出码 3 结束', baselineStatus: 'passed' });
      expect(report.items[1]).toMatchObject({ status: 'passed', exitCode: 0, error: null, baselineStatus: 'failed' });
      expect(report.items[2]).toMatchObject({ status: 'passed', exitCode: 0, error: null, baselineStatus: null });

      // 基线 passed 而本次 error 也算 regression。
      const stubErr = makeStubExec({ 'cmd:reg': () => makeResult('error', { durationMs: 1 }) });
      const reportErr = await runEvalGateBundle(
        makeBundle({
          cases: [makeCase({ caseId: 'c-reg', title: '错误也是回退', command: 'cmd:reg', baselineStatus: 'passed' })],
        }),
        gateOpts(root, stubErr.exec)
      );
      expect(reportErr.items[0].delta).toBe('regression');
      expect(reportErr.verdict).toBe('blocked');
      expect(reportErr.exitCode).toBe(1);
    } finally {
      rmQuiet(tmp);
    }
  });

  test('单条 exec 抛错/超时/缺退出码/nonzero 判定为 error 或 failed，不中断其他用例；error 与输出有界', async () => {
    const { tmp, root } = mkWorkDir('gate-errors');
    try {
      const bundle = makeBundle({
        baseline: { runId: 'run-base', source: 'previous', capturedAt: NOW, total: 0, passed: 0, failed: 0, error: 0, skipped: 0 },
        cases: [
          makeCase({ caseId: 'c-throw', title: '抛错', command: 'cmd:throw', baselineStatus: null }),
          makeCase({ caseId: 'c-throw-long', title: '长抛错', command: 'cmd:throw-long', baselineStatus: null }),
          makeCase({ caseId: 'c-timeout', title: '超时', command: 'cmd:timeout', timeoutMs: 9000, baselineStatus: null }),
          makeCase({ caseId: 'c-noexit', title: '缺退出码', command: 'cmd:noexit', baselineStatus: null }),
          makeCase({ caseId: 'c-rawexit', title: '成功缺退出码', command: 'cmd:rawexit', baselineStatus: null }),
          makeCase({ caseId: 'c-failed', title: '非零退出', command: 'cmd:failed', baselineStatus: null }),
          makeCase({ caseId: 'c-long', title: '超长输出', command: 'cmd:long', baselineStatus: null }),
          makeCase({ caseId: 'c-ok', title: '最后通过', command: 'cmd:ok', baselineStatus: null }),
          makeCase({ caseId: 'c-failed-long', title: '超长错误', command: 'cmd:failed-long', baselineStatus: null }),
        ],
      });
      const stub = makeStubExec({
        'cmd:throw': () => {
          throw new Error('boom-exec');
        },
        'cmd:throw-long': () => {
          throw new Error('E'.repeat(2000));
        },
        'cmd:timeout': () => makeResult('timeout', { stdout: 'partial-out', stderr: 'slow-err', durationMs: 20 }),
        'cmd:noexit': () => makeResult('error', { durationMs: 3 }),
        'cmd:rawexit': () => {
          const r: any = makeResult('error', { durationMs: 2 });
          r.success = true;
          return r;
        },
        'cmd:failed': () => makeResult('failed', { exitCode: 2, error: 'raw-bad', stderr: 'bad-err', durationMs: 8 }),
        'cmd:long': () => makeResult('passed', { stdout: 'x'.repeat(9000), durationMs: 1 }),
        'cmd:ok': () => makeResult('passed', { stdout: 'final-ok', durationMs: 1 }),
        'cmd:failed-long': () => makeResult('failed', { exitCode: 5, error: 'R'.repeat(2000), durationMs: 1 }),
      });
      const report = await runEvalGateBundle(bundle, gateOpts(root, stub.exec));

      expect(stub.calls.map((c) => c.command)).toEqual(bundle.cases.map((c) => c.command));
      expect(report.items).toHaveLength(9);
      expect(report.items.map((i) => i.status)).toEqual([
        'error',
        'error',
        'error',
        'error',
        'error',
        'failed',
        'passed',
        'passed',
        'failed',
      ]);
      expect(report.items.map((i) => i.delta)).toEqual(Array(9).fill('new'));
      expect(report.items.map((i) => i.position)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
      expect(report.items.map((i) => i.exitCode)).toEqual([null, null, null, null, null, 2, 0, 0, 5]);

      // 抛错：error=命令执行异常：<msg>，exitCode null，outputExcerpt 空，durationMs 按真实耗时（固定时钟 → 0）。
      expect(report.items[0].error).toBe('命令执行异常：boom-exec');
      expect(report.items[0].outputExcerpt).toBe('');
      expect(report.items[0].durationMs).toBe(0);
      // 异常消息经 errorMessage 截断（500，含省略号）后加前缀：总长 507 ≤ 1000。
      expect(report.items[1].error!.startsWith('命令执行异常：')).toBe(true);
      expect(report.items[1].error).toBe(`命令执行异常：${'E'.repeat(499)}…`);
      expect(report.items[1].error!.length).toBe(507);
      // 超时：error=命令执行超时（<timeoutMs>ms），输出仍进入摘录。
      expect(report.items[2].error).toBe('命令执行超时（9000ms）');
      expect(report.items[2].durationMs).toBe(20);
      expect(report.items[2].outputExcerpt).toContain('partial-out');
      expect(report.items[2].outputExcerpt).toContain('slow-err');
      expect(report.items[2].timeoutMs).toBe(9000);
      // 缺退出码两种文案。
      expect(report.items[3].error).toBe('命令执行失败且未返回退出码');
      expect(report.items[4].error).toBe('命令执行结果缺少退出码');
      // 非零退出 → failed，附带 rawError 与摘录。
      expect(report.items[5]).toMatchObject({ status: 'failed', durationMs: 8, error: '命令以退出码 2 结束：raw-bad' });
      expect(report.items[5].outputExcerpt).toContain('bad-err');
      expect(report.items[5].outputExcerpt).toContain('raw-bad');
      // 输出摘录 ≤4000。
      expect(report.items[6].status).toBe('passed');
      expect(report.items[6].outputExcerpt).toHaveLength(4000);
      expect(report.items[7]).toMatchObject({ status: 'passed', exitCode: 0, error: null });
      expect(report.items[7].outputExcerpt).toContain('final-ok');
      // 原始错误消息超长 → error 截断到 1000（含省略号）。
      expect(report.items[8].status).toBe('failed');
      expect(report.items[8].exitCode).toBe(5);
      expect(report.items[8].error!.startsWith('命令以退出码 5 结束：')).toBe(true);
      expect(report.items[8].error!.length).toBe(1000);
      expect(report.items[8].error!.endsWith('…')).toBe(true);

      // 汇总：无回归（基线未包含）→ 不 blocked；单条 error 不产生运行器级 error。
      expect(report.verdict).toBe('pass');
      expect(report.exitCode).toBe(0);
      expect(report.error).toBeNull();
      expect(report.totals).toEqual({
        total: 9,
        passed: 2,
        failed: 2,
        error: 5,
        skipped: 0,
        regressions: 0,
        fixed: 0,
        same: 0,
        newCases: 9,
        passRate: 2 / 9,
        minPassRateMet: null,
      });
    } finally {
      rmQuiet(tmp);
    }
  });

  test('cwd 无效（.. 逃逸、绝对路径、目录不存在、符号链接逃逸）→ 不调用 exec、status error、其余用例继续', async () => {
    const { tmp, root } = mkWorkDir('gate-cwd');
    try {
      const outside = path.join(tmp, 'outside');
      fs.mkdirSync(outside, { recursive: true });
      const linkPath = path.join(root, 'escape-link');
      let linked = false;
      try {
        fs.symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
        linked = true;
      } catch {
        linked = false;
      }

      const cases: EvalGateBundleCase[] = [
        makeCase({ caseId: 'c-dotdot', title: '上级逃逸', command: 'cmd:bad1', cwd: '../outside', baselineStatus: null }),
        makeCase({ caseId: 'c-abs', title: '绝对路径', command: 'cmd:bad2', cwd: '/abs/path', baselineStatus: null }),
        makeCase({ caseId: 'c-missing', title: '目录不存在', command: 'cmd:bad3', cwd: 'missing-dir', baselineStatus: null }),
      ];
      if (linked) {
        cases.push(makeCase({ caseId: 'c-link', title: '符号链接逃逸', command: 'cmd:bad4', cwd: 'escape-link', baselineStatus: null }));
      }
      cases.push(makeCase({ caseId: 'c-valid', title: '有效子目录', command: 'cmd:ok', cwd: 'sub', baselineStatus: null }));

      const stub = makeStubExec({ 'cmd:ok': () => makeResult('passed', { stdout: 'valid ran', durationMs: 4 }) });
      const report = await runEvalGateBundle(makeBundle({ baseline: { ...makePayload().baseline, total: 0, passed: 0, failed: 0 }, cases }), gateOpts(root, stub.exec));

      // 只有 cwd 有效的用例真正调用了 exec。
      expect(stub.calls.map((c) => c.command)).toEqual(['cmd:ok']);
      expect(stub.calls[0].cwd).toBe(fs.realpathSync.native(path.join(root, 'sub')));
      expect(report.items).toHaveLength(cases.length);
      const byId = new Map(report.items.map((i) => [i.caseId, i]));
      for (const bad of ['c-dotdot', 'c-abs', 'c-missing', ...(linked ? ['c-link'] : [])]) {
        const item = byId.get(bad)!;
        expect(item.status).toBe('error');
        expect(item.exitCode).toBeNull();
        expect(item.outputExcerpt).toBe('');
        expect(item.error).not.toBeNull();
        expect(item.error!.startsWith('工作目录无效，未执行命令：')).toBe(true);
        expect(item.delta).toBe('new');
      }
      expect(byId.get('c-dotdot')!.error).toContain('不允许 ..');
      expect(byId.get('c-abs')!.error).toContain('必须是工作区内的相对路径');
      expect(byId.get('c-missing')!.error).toContain('cwd 不存在：missing-dir');
      if (linked) expect(byId.get('c-link')!.error).toContain('越出工作区');
      expect(byId.get('c-valid')).toMatchObject({ status: 'passed', exitCode: 0, delta: 'new', error: null });
      expect(byId.get('c-valid')!.position).toBe(cases.length - 1);

      expect(report.verdict).toBe('pass');
      expect(report.exitCode).toBe(0);
      expect(report.error).toBeNull();
      expect(report.totals).toMatchObject({
        total: cases.length,
        passed: 1,
        failed: 0,
        error: cases.length - 1,
        skipped: 0,
        regressions: 0,
        newCases: cases.length,
        passRate: 1 / cases.length,
      });
    } finally {
      rmQuiet(tmp);
    }
  });

  test('工作区根目录不存在/不是目录 → inconclusive、exitCode 2、items 全 skipped、不调用 exec、totals 正确', async () => {
    const { tmp, root } = mkWorkDir('gate-root');
    try {
      const notDir = path.join(tmp, 'not-a-dir.txt');
      fs.writeFileSync(notDir, 'x', 'utf8');
      const cases = [
        makeCase({ caseId: 'c1', title: '用例一', command: 'cmd:pass', timeoutMs: 9000, baselineStatus: 'passed' }),
        makeCase({ caseId: 'c2', title: '用例二', command: 'cmd:fail', timeoutMs: 5000, baselineStatus: null }),
      ];
      const bundle = makeBundle({ cases });

      for (const badRoot of [path.join(tmp, 'no-such-dir'), notDir]) {
        const stub = makeStubExec({});
        const report = await runEvalGateBundle(
          bundle,
          gateOpts(badRoot, stub.exec, { policy: { minPassRate: 0.9 }, now: () => NOW + 5 })
        );
        expect(stub.calls).toHaveLength(0);
        expect(report.format).toBe(EVAL_GATE_REPORT_FORMAT);
        expect(report.verdict).toBe('inconclusive');
        expect(report.exitCode).toBe(2);
        expect(EVAL_GATE_EXIT_CODES.inconclusive).toBe(2);
        expect(report.error).not.toBeNull();
        expect(report.error!).toContain('工作区根目录不存在或不可访问');
        expect(report.verdictReason.startsWith('无法判定：')).toBe(true);
        expect(report.verdictReason).toContain(report.error!);
        expect(report.policy).toEqual({ minPassRate: 0.9 });
        expect(report.totals).toEqual({
          total: 2,
          passed: 0,
          failed: 0,
          error: 0,
          skipped: 2,
          regressions: 0,
          fixed: 0,
          same: 0,
          newCases: 0,
          passRate: 0,
          minPassRateMet: false,
        });
        expect(report.items).toHaveLength(2);
        for (let i = 0; i < cases.length; i += 1) {
          expect(report.items[i]).toMatchObject({
            caseId: cases[i].caseId,
            title: cases[i].title,
            command: cases[i].command,
            cwd: cases[i].cwd,
            status: 'skipped',
            exitCode: null,
            durationMs: null,
            outputExcerpt: '',
            error: report.error,
            baselineStatus: cases[i].baselineStatus,
            delta: 'unknown',
            position: i,
            timeoutMs: cases[i].timeoutMs,
          });
        }
        // 该报告渲染为 JUnit：skipped 计数、时间 0.000、错误信息作为 skipped message（转义）。
        const xml = renderEvalGateJUnit(report);
        expect(xml).toContain('tests="2" failures="0" errors="0" skipped="2" time="0.000"');
        expect(xml).toContain('classname="starup.eval"');
        expect((xml.match(/<skipped message="/g) || []).length).toBe(2);
        expect(xml).not.toContain('<failure');
        expect(xml).not.toContain('<error');
      }

      // 空字符串根目录同样无效。
      const stub = makeStubExec({});
      const emptyRoot = await runEvalGateBundle(bundle, gateOpts('   ', stub.exec));
      expect(stub.calls).toHaveLength(0);
      expect(emptyRoot.verdict).toBe('inconclusive');
      expect(emptyRoot.exitCode).toBe(2);
      expect(emptyRoot.error).toContain('工作区根目录不存在或不可访问');

      // 有效根目录仍可正常执行（对照）。
      const ok = await runEvalGateBundle(
        makeBundle({ cases: [makeCase({ caseId: 'c-ok', title: '正常', command: 'cmd:pass', cwd: 'sub', baselineStatus: 'passed' })] }),
        gateOpts(root, makeStubExec({}).exec)
      );
      expect(ok.verdict).toBe('pass');
      expect(ok.error).toBeNull();
    } finally {
      rmQuiet(tmp);
    }
  });

  test('minPassRate 策略：达标/未达标/阈值相等/非法值/null 不启用；不覆盖既有 blocked/inconclusive 原因', async () => {
    const { tmp, root } = mkWorkDir('gate-policy');
    try {
      const fiveCases = (passedCount: number): EvalGateBundleCase[] =>
        Array.from({ length: 5 }, (_, i) =>
          makeCase({
            caseId: `c${i}`,
            title: `策略用例 ${i}`,
            command: i < passedCount ? 'cmd:pass' : 'cmd:fail',
            baselineStatus: 'failed',
          })
        );
      const stubPassFail = makeStubExec({ 'cmd:fail': () => makeResult('failed', { exitCode: 1, stdout: '', stderr: 'no' }) });
      const base = { runId: 'run-base', source: 'previous' as const, capturedAt: NOW, total: 5, passed: 0, failed: 5, error: 0, skipped: 0 };

      // 4/5 = 0.8，恰好等于阈值 → pass；fixed 4，same 1，无回归。
      const atThreshold = await runEvalGateBundle(makeBundle({ baseline: base, cases: fiveCases(4) }), gateOpts(root, stubPassFail.exec, { policy: { minPassRate: 0.8 } }));
      expect(atThreshold.policy).toEqual({ minPassRate: 0.8 });
      expect(atThreshold.verdict).toBe('pass');
      expect(atThreshold.exitCode).toBe(0);
      expect(atThreshold.verdictReason).toContain('无回归');
      expect(atThreshold.totals).toMatchObject({ passRate: 0.8, minPassRateMet: true, regressions: 0, fixed: 4, same: 1 });

      // 3/5 = 0.6 < 0.8，无回归也按策略 blocked。
      const below = await runEvalGateBundle(makeBundle({ baseline: base, cases: fiveCases(3) }), gateOpts(root, stubPassFail.exec, { policy: { minPassRate: 0.8 } }));
      expect(below.verdict).toBe('blocked');
      expect(below.exitCode).toBe(1);
      expect(below.verdictReason).toContain('未达到最低通过率');
      expect(below.verdictReason).toContain('最低 80%');
      expect(below.verdictReason).toContain('实际 60%');
      expect(below.verdictReason).toContain('3/5');
      expect(below.totals).toMatchObject({ passRate: 0.6, minPassRateMet: false, regressions: 0, fixed: 3, same: 2 });

      // 同一内容但 minPassRate=null → 放行（策略未启用）。
      const nullPolicy = await runEvalGateBundle(makeBundle({ baseline: base, cases: fiveCases(3) }), gateOpts(root, stubPassFail.exec, { policy: { minPassRate: null } }));
      expect(nullPolicy.verdict).toBe('pass');
      expect(nullPolicy.exitCode).toBe(0);
      expect(nullPolicy.totals.minPassRateMet).toBeNull();
      expect(nullPolicy.totals.passRate).toBe(0.6);

      // minPassRate=1：全部通过才 pass。
      const allPass = await runEvalGateBundle(makeBundle({ baseline: base, cases: fiveCases(5) }), gateOpts(root, stubPassFail.exec, { policy: { minPassRate: 1 } }));
      expect(allPass.verdict).toBe('pass');
      expect(allPass.totals.minPassRateMet).toBe(true);
      expect(allPass.totals.passRate).toBe(1);
      const oneFail = await runEvalGateBundle(makeBundle({ baseline: base, cases: fiveCases(4) }), gateOpts(root, stubPassFail.exec, { policy: { minPassRate: 1 } }));
      expect(oneFail.verdict).toBe('blocked');
      expect(oneFail.totals.minPassRateMet).toBe(false);

      // 非法策略值（越界/非数字）归一为 null（不因阈值阻断）。
      for (const bad of [1.5, -0.1, NaN, Infinity, '0.5' as any, undefined as any]) {
        const r = await runEvalGateBundle(
          makeBundle({ baseline: base, cases: fiveCases(3) }),
          gateOpts(root, stubPassFail.exec, { policy: { minPassRate: bad } })
        );
        expect(r.policy).toEqual({ minPassRate: null });
        expect(r.verdict).toBe('pass');
        expect(r.totals.minPassRateMet).toBeNull();
      }
      // 未传 policy → 默认 null。
      const noPolicy = await runEvalGateBundle(makeBundle({ baseline: base, cases: fiveCases(3) }), gateOpts(root, stubPassFail.exec));
      expect(noPolicy.policy).toEqual({ minPassRate: null });
      expect(noPolicy.verdict).toBe('pass');

      // 既有回归 blocked：保持回归原因（不被通过率原因覆盖），即使通过率也低于阈值。
      const regBundle = makeBundle({
        baseline: { ...base, total: 1, passed: 1, failed: 0 },
        cases: [makeCase({ caseId: 'c-reg', title: '回归用例', command: 'cmd:fail', baselineStatus: 'passed' })],
      });
      const reg = await runEvalGateBundle(regBundle, gateOpts(root, stubPassFail.exec, { policy: { minPassRate: 0.99 } }));
      expect(reg.verdict).toBe('blocked');
      expect(reg.exitCode).toBe(1);
      expect(reg.verdictReason).toContain('检测到 1 个回归');
      expect(reg.verdictReason).not.toContain('最低通过率');
      expect(reg.totals).toMatchObject({ passRate: 0, minPassRateMet: false, regressions: 1 });

      // 无基线 inconclusive：即使通过率低于阈值也保持 inconclusive / exitCode 2。
      const incon = await runEvalGateBundle(
        makeBundle({ baseline: { ...base, runId: '' }, cases: fiveCases(5) }),
        gateOpts(root, stubPassFail.exec, { policy: { minPassRate: 0.99 } })
      );
      expect(incon.verdict).toBe('inconclusive');
      expect(incon.exitCode).toBe(2);
      expect(incon.verdictReason).toContain('尚无基线');
      expect(incon.verdictReason).not.toContain('最低通过率');
      expect(incon.totals).toMatchObject({ passRate: 1, minPassRateMet: true });
    } finally {
      rmQuiet(tmp);
    }
  });

  test('explicit 基线视为有基线；harnessVersion/cliVersion 可覆盖；now 时钟 → durationMs 与执行耗时', async () => {
    const { tmp, root } = mkWorkDir('gate-meta');
    try {
      // 通过：explicit + previous 一样参与回归判定。
      let t = NOW;
      const now = () => {
        t += 12;
        return t;
      };
      const passBundle = makeBundle({
        baseline: { runId: 'run-explicit', source: 'explicit', capturedAt: NOW - 100, total: 1, passed: 1, failed: 0, error: 0, skipped: 0 },
        cases: [makeCase({ caseId: 'c1', title: '显式基线用例', command: 'cmd:pass', baselineStatus: 'passed' })],
      });
      const stub = makeStubExec({ 'cmd:pass': () => makeResult('passed', { stdout: 'ok', durationMs: 5 }) });
      const pass = await runEvalGateBundle(passBundle, {
        root,
        exec: stub.exec,
        now,
        harnessVersion: 'custom-harness-9',
        cliVersion: 'custom-cli-3',
      });
      expect(pass.verdict).toBe('pass');
      expect(pass.exitCode).toBe(0);
      expect(pass.verdictReason).toContain('无回归');
      expect(pass.harnessVersion).toBe('custom-harness-9');
      expect(pass.cliVersion).toBe('custom-cli-3');
      expect(pass.baseline.source).toBe('explicit');
      // now 调用 4 次：startedAt、itemStartedAt、itemFinishedAt、generatedAt → 相差 36ms。
      expect(pass.startedAt).toBe(NOW + 12);
      expect(pass.generatedAt).toBe(NOW + 48);
      expect(pass.durationMs).toBe(36);
      expect(pass.durationMs).toBe(pass.generatedAt - pass.startedAt);

      // 有回归：explicit 基线下 blocked。
      const regBundle = makeBundle({
        baseline: { runId: 'run-explicit', source: 'explicit', capturedAt: NOW - 100, total: 1, passed: 1, failed: 0, error: 0, skipped: 0 },
        cases: [makeCase({ caseId: 'c1', title: '显式基线回退', command: 'cmd:fail', baselineStatus: 'passed' })],
      });
      const reg = await runEvalGateBundle(regBundle, gateOpts(root, makeStubExec({ 'cmd:fail': () => makeResult('failed', { exitCode: 2 }) }).exec));
      expect(reg.verdict).toBe('blocked');
      expect(reg.exitCode).toBe(1);
      expect(reg.verdictReason).toContain('检测到 1 个回归');

      // exec 抛错时按 now 真实耗时记 durationMs（12ms）；生成的报告 durationMs 仍为 36ms。
      const throwStub: EvalGateExecFn = async () => {
        throw new Error('sync-boom');
      };
      let t2 = NOW;
      const now2 = () => {
        t2 += 12;
        return t2;
      };
      const errored = await runEvalGateBundle(makeBundle({ cases: [makeCase({ command: 'cmd:boom', baselineStatus: 'passed' })] }), {
        root,
        exec: throwStub,
        now: now2,
      });
      expect(errored.items[0]).toMatchObject({ status: 'error', exitCode: null, durationMs: 12, outputExcerpt: '', error: '命令执行异常：sync-boom' });
      expect(errored.durationMs).toBe(36);
      expect(errored.items[0].delta).toBe('regression');
      expect(errored.verdict).toBe('blocked');
      expect(errored.exitCode).toBe(1);
    } finally {
      rmQuiet(tmp);
    }
  });
});

// ════════════════════════════════════════════════════════════════
// 5. 真实受控执行（默认 runControlledExec）
// ════════════════════════════════════════════════════════════════

describe('真实受控执行', () => {
  test('默认 runControlledExec：node -e 通过/非零退出，cwd 生效，输出摘录与退出码如实写入报告', async () => {
    const { tmp, root } = mkWorkDir('gate-real');
    try {
      const passCmd = 'node -e "process.exit(0)"';
      const failCmd = 'node -e "console.error(\'gate-real-fail\'); process.exit(7)"';
      const bundle = makeBundle({
        baseline: { runId: 'run-base', source: 'previous', capturedAt: NOW, total: 1, passed: 1, failed: 0, error: 0, skipped: 0 },
        cases: [
          makeCase({ caseId: 'real-pass', title: '真实通过', command: passCmd, cwd: 'sub/inner', timeoutMs: 30000, baselineStatus: 'passed' }),
          makeCase({ caseId: 'real-fail', title: '真实失败', command: failCmd, cwd: '.', timeoutMs: 30000, baselineStatus: null }),
        ],
      });
      const report = await runEvalGateBundle(bundle, { root });
      expect(report.items).toHaveLength(2);
      expect(report.items[0]).toMatchObject({ caseId: 'real-pass', status: 'passed', exitCode: 0, delta: 'same', baselineStatus: 'passed', error: null });
      expect(typeof report.items[0].durationMs).toBe('number');
      expect(report.items[0].durationMs!).toBeGreaterThanOrEqual(0);

      expect(report.items[1]).toMatchObject({ caseId: 'real-fail', status: 'failed', exitCode: 7, delta: 'new', baselineStatus: null });
      // 受控执行会把 stderr/退出说明并入 rawError，因此 error 以退出码说明开头并附带细节。
      expect(report.items[1].error!.startsWith('命令以退出码 7 结束')).toBe(true);
      expect(report.items[1].outputExcerpt).toContain('gate-real-fail');
      expect(typeof report.items[1].durationMs).toBe('number');
      expect(report.items[1].durationMs!).toBeGreaterThanOrEqual(0);

      // 无回归（失败用例是新增）→ pass；totals 如实反映 1 通过 / 1 失败。
      expect(report.verdict).toBe('pass');
      expect(report.exitCode).toBe(0);
      expect(report.error).toBeNull();
      expect(report.totals).toMatchObject({ total: 2, passed: 1, failed: 1, error: 0, skipped: 0, regressions: 0, newCases: 1, passRate: 0.5 });
      expect(report.cliVersion).toBe(readHarnessVersion());
    } finally {
      rmQuiet(tmp);
    }
  });
});

// ════════════════════════════════════════════════════════════════
// 6. JUnit 渲染
// ════════════════════════════════════════════════════════════════

function mkGateItem(over: Partial<EvalGateItem> & { position: number }): EvalGateItem {
  return {
    caseId: `c${over.position}`,
    title: '用例',
    command: 'cmd',
    cwd: '.',
    status: 'passed',
    exitCode: 0,
    durationMs: 0,
    outputExcerpt: '',
    error: null,
    baselineStatus: null,
    delta: 'new',
    timeoutMs: 120000,
    ...over,
  };
}

describe('renderEvalGateJUnit', () => {
  test('合法 JUnit 结构、tests/failures/errors/skipped 计数、time、timestamp 与 properties', () => {
    const items: EvalGateItem[] = [
      mkGateItem({ position: 0, title: '通过用例', status: 'passed', exitCode: 0, durationMs: 1250, delta: 'same', baselineStatus: 'passed' }),
      mkGateItem({
        position: 1,
        title: `坏 <用例> & "引号" '单'`,
        status: 'failed',
        exitCode: 1,
        durationMs: 250,
        outputExcerpt: `<tag> & "quotes" 'apos' ]]>`,
        error: `退出码 <1> & "bad"`,
        delta: 'regression',
        baselineStatus: 'passed',
      }),
      mkGateItem({
        position: 2,
        title: '错误用例',
        status: 'error',
        exitCode: null,
        durationMs: 500,
        outputExcerpt: '',
        error: `执行<异常> & "err"`,
        delta: 'new',
      }),
      mkGateItem({ position: 3, title: '跳过用例', status: 'skipped', exitCode: null, durationMs: null, error: null, delta: 'unknown' }),
    ];
    const report: EvalGateReport = {
      format: EVAL_GATE_REPORT_FORMAT,
      bundleFormat: EVAL_GATE_BUNDLE_FORMAT,
      bundlePayloadHash: SAMPLE_HASH,
      generatedAt: NOW,
      startedAt: NOW - 2000,
      durationMs: 2000,
      harnessVersion: '26.12.1',
      cliVersion: '26.12.1-cli',
      environment: { platform: 'win32', arch: 'x64', node: 'v24.0.0' },
      baseline: { runId: 'run-base-1', source: 'previous', capturedAt: NOW - 1000, total: 3, passed: 2, failed: 1, error: 0, skipped: 0 },
      policy: { minPassRate: 0.8 },
      verdict: 'blocked',
      verdictReason: '检测到 1 个回归',
      exitCode: 1,
      error: null,
      totals: { total: 4, passed: 1, failed: 1, error: 1, skipped: 1, regressions: 1, fixed: 0, same: 0, newCases: 1, passRate: 0.25, minPassRateMet: false },
      items,
    };
    const xml = renderEvalGateJUnit(report);

    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n')).toBe(true);
    expect(xml).toContain('<testsuites name="StarUp Eval Gate" tests="4" failures="1" errors="1" skipped="1" time="2.000">');
    expect(xml).toContain(
      `<testsuite name="StarUp Eval Gate" tests="4" failures="1" errors="1" skipped="1" time="2.000" timestamp="${new Date(NOW).toISOString()}">`
    );
    expect(xml.trimEnd().endsWith('</testsuite>\n</testsuites>')).toBe(true);
    // 结束标签完整成对。
    expect((xml.match(/<testcase /g) || []).length).toBe(4);
    expect((xml.match(/<\/testcase>/g) || []).length).toBe(3);
    expect((xml.match(/<failure /g) || []).length).toBe(1);
    expect((xml.match(/<error /g) || []).length).toBe(1);
    expect((xml.match(/<skipped /g) || []).length).toBe(1);

    // properties 至少覆盖约定的键与值。
    for (const key of [
      'verdict',
      'exitCode',
      'baselineRunId',
      'baselineSource',
      'payloadHash',
      'passRate',
      'minPassRate',
      'harnessVersion',
      'cliVersion',
      'platform',
      'arch',
      'node',
    ]) {
      expect(xml).toContain(`<property name="${key}" value="`);
    }
    expect(xml).toContain('<property name="verdict" value="blocked"/>');
    expect(xml).toContain('<property name="exitCode" value="1"/>');
    expect(xml).toContain('<property name="baselineRunId" value="run-base-1"/>');
    expect(xml).toContain('<property name="baselineSource" value="previous"/>');
    expect(xml).toContain(`<property name="payloadHash" value="${SAMPLE_HASH}"/>`);
    expect(xml).toContain('<property name="passRate" value="0.25"/>');
    expect(xml).toContain('<property name="minPassRate" value="0.8"/>');
    expect(xml).toContain('<property name="harnessVersion" value="26.12.1"/>');
    expect(xml).toContain('<property name="cliVersion" value="26.12.1-cli"/>');
    expect(xml).toContain('<property name="platform" value="win32"/>');
    expect(xml).toContain('<property name="node" value="v24.0.0"/>');

    // passed 映射为空 testcase（自闭合、无子节点），same 不带后缀。
    expect(xml).toContain('<testcase name="1. 通过用例" classname="starup.eval" time="1.250"/>');
    // regression 带后缀，标题/属性全部 XML 转义。
    expect(xml).toContain(
      '<testcase name="2. 坏 &lt;用例&gt; &amp; &quot;引号&quot; &apos;单&apos; [regression]" classname="starup.eval" time="0.250">'
    );
    expect(xml).toContain(
      '<failure message="退出码 &lt;1&gt; &amp; &quot;bad&quot;" type="CommandFailed">&lt;tag&gt; &amp; &quot;quotes&quot; &apos;apos&apos; ]]&gt;</failure>'
    );
    // error 映射。
    expect(xml).toContain('<testcase name="3. 错误用例 [new]" classname="starup.eval" time="0.500">');
    expect(xml).toContain('<error message="执行&lt;异常&gt; &amp; &quot;err&quot;" type="ExecutionError"></error>');
    // skipped 映射（无 error 用“未执行”兜底）。
    expect(xml).toContain('<testcase name="4. 跳过用例 [unknown]" classname="starup.eval" time="0.000">');
    expect(xml).toContain('<skipped message="未执行"/>');

    // 原始特殊字符不得泄漏到属性/文本中。
    expect(xml).not.toContain('<tag>');
    expect(xml).not.toContain(']]>');
    expect(xml).not.toContain('"引号"');
    expect(xml).not.toContain('执行<异常>');
    // 属性引号成对：每个 testcase 开标签后紧跟属性 value。
    for (const line of xml.split('\n').filter((l) => l.includes('<testcase '))) {
      expect(line).toMatch(/^ {4}<testcase name="[^"]*" classname="starup\.eval" time="\d+\.\d{3}"(\s*\/>|>)$/);
    }
  });

  test('minPassRate=null 与 passRate=null 的 property 兜底；skipped 有 error 时用 error 文本', () => {
    const report: EvalGateReport = {
      format: EVAL_GATE_REPORT_FORMAT,
      bundleFormat: EVAL_GATE_BUNDLE_FORMAT,
      bundlePayloadHash: SAMPLE_HASH,
      generatedAt: NOW,
      startedAt: NOW,
      durationMs: 0,
      harnessVersion: '26.12.1',
      cliVersion: '26.12.1',
      environment: { platform: 'linux', arch: 'arm64', node: 'v24.1.0' },
      baseline: { runId: 'run-x', source: 'explicit', capturedAt: NOW, total: 1, passed: 0, failed: 0, error: 0, skipped: 1 },
      policy: { minPassRate: null },
      verdict: 'inconclusive',
      verdictReason: '无法判定',
      exitCode: 2,
      error: '工作区根目录不存在或不可访问：ENOENT',
      totals: { total: 1, passed: 0, failed: 0, error: 0, skipped: 1, regressions: 0, fixed: 0, same: 0, newCases: 0, passRate: 0, minPassRateMet: null },
      items: [
        mkGateItem({
          position: 0,
          title: '被跳过',
          status: 'skipped',
          exitCode: null,
          durationMs: null,
          error: '工作区根目录不存在或不可访问：ENOENT & <gone>',
          delta: 'unknown',
        }),
      ],
    };
    const xml = renderEvalGateJUnit(report);
    expect(xml).toContain('<property name="passRate" value="0"/>');
    expect(xml).toContain('<property name="minPassRate" value="none"/>');
    expect(xml).toContain('<property name="verdict" value="inconclusive"/>');
    expect(xml).toContain('<property name="baselineSource" value="explicit"/>');
    expect(xml).toContain('<property name="platform" value="linux"/>');
    expect(xml).toContain('<skipped message="工作区根目录不存在或不可访问：ENOENT &amp; &lt;gone&gt;"/>');
    expect(xml).toContain('tests="1" failures="0" errors="0" skipped="1" time="0.000"');
  });
});

// ════════════════════════════════════════════════════════════════
// 7. readHarnessVersion
// ════════════════════════════════════════════════════════════════

describe('readHarnessVersion', () => {
  test('读取包根 package.json 的 version；读取失败或缺失时回退 0.0.0', () => {
    const version = readHarnessVersion();
    expect(typeof version).toBe('string');
    expect(version).toMatch(/^\d+\.\d+\.\d+/);
    expect(version).not.toBe('0.0.0');

    // ts-jest 的 CJS 命名空间对象属性不可重定义，无法 spyOn(fs, 'readFileSync')；
    // 改在隔离模块图中用 doMock('fs') 替换读取实现，验证失败/空白/非 JSON 三类回退。
    const loadWithRead = (readFileSync: () => string): typeof import('../evalGate') => {
      jest.resetModules();
      jest.doMock('fs', () => {
        const actual = jest.requireActual<typeof import('fs')>('fs');
        return { ...actual, readFileSync };
      });
      let mod: typeof import('../evalGate') | undefined;
      try {
        jest.isolateModules(() => {
          mod = require('../evalGate') as typeof import('../evalGate');
        });
      } finally {
        jest.dontMock('fs');
        jest.resetModules();
      }
      return mod!;
    };

    expect(loadWithRead(() => {
      throw new Error('EACCES');
    }).readHarnessVersion()).toBe('0.0.0');
    expect(loadWithRead(() => '{"version":"  "}').readHarnessVersion()).toBe('0.0.0');
    expect(loadWithRead(() => 'not json').readHarnessVersion()).toBe('0.0.0');
    expect(loadWithRead(() => '{"name":"starup","version":"9.8.7"}').readHarnessVersion()).toBe('9.8.7');
  });
});

// ════════════════════════════════════════════════════════════════
// 8. HTTP /api/evals/gate-bundle
// ════════════════════════════════════════════════════════════════

describe('HTTP /api/evals/gate-bundle', () => {
  let tmp = '';
  let root = '';
  let store: WebStore;
  let svc: EvalService;
  let mcp: McpManager;
  let runner: WebRunner | null = null;
  let server: http.Server | null = null;
  let base = '';
  let wsId = '';
  let clock = NOW;
  let gate: Deferred<void>;
  let stub: ReturnType<typeof makeStubExec>;

  beforeEach(async () => {
    const wd = mkWorkDir('gate-http');
    tmp = wd.tmp;
    root = wd.root;
    store = freshStore('gate-http');
    wsId = makeWorkspace(store, root, 'ws-gate-http');
    clock = NOW;
    gate = deferred();
    stub = makeStubExec({
      'cmd:gated': async () => {
        await gate.promise;
        return makeResult('passed', { stdout: 'gated ok' });
      },
      'cmd:pass': () => makeResult('passed', { stdout: 'http ok' }),
    });
    svc = new EvalService(store, { exec: stub.exec, now: () => clock });
    mcp = new McpManager(store, () => undefined);
    runner = new WebRunner(store, mcp, () => undefined);
    const ctx = createWebApp(store, mcp, runner, { apiOnly: true, evalService: svc });
    server = http.createServer(ctx.app);
    servers.push(server);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as any;
    base = `http://127.0.0.1:${addr.port}/api`;
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    try {
      await (runner as any)?.shutdown?.();
    } catch {
      /* ignore */
    }
    runner = null;
    rmQuiet(tmp);
  });

  async function call(method: string, pathname: string, payload?: unknown): Promise<{ status: number; body: any; headers: Headers }> {
    const res = await fetch(`${base}${pathname}`, {
      method,
      headers: payload !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: payload !== undefined ? JSON.stringify(payload) : undefined,
    });
    const text = await res.text();
    let body: any = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* keep text */
    }
    return { status: res.status, body, headers: res.headers };
  }

  test('全链路：创建用例 → 运行完成 → 导出 previous / explicit / pinned → verify 与 parse；停用后 400', async () => {
    // 创建用例并跑一次 completed 运行。
    const created = await call('POST', '/evals/cases', {
      workspaceId: wsId,
      title: 'HTTP 门禁用例',
      description: '接口导出的用例',
      command: 'cmd:pass',
      cwd: 'sub',
      timeoutMs: 8000,
    });
    expect(created.status).toBe(201);
    const caseId = created.body.case.id;
    expect(created.body.case).toMatchObject({ workspaceId: wsId, command: 'cmd:pass', cwd: 'sub', timeoutMs: 8000, enabled: true });

    const started = await call('POST', '/evals/runs', { workspaceId: wsId });
    expect(started.status).toBe(202);
    const runId = started.body.runId;
    const finished = await svc.waitForRun(runId);
    expect(finished.status).toBe('completed');
    expect(finished).toMatchObject({ total: 1, passed: 1, failed: 0, error: 0, skipped: 0, baselineSource: 'none', verdict: 'inconclusive' });

    // 默认（previous）：200，直接返回 bundle 对象（不包 {bundle}），带 Cache-Control: no-store。
    const res = await call('GET', `/evals/gate-bundle?workspaceId=${wsId}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const bundle = res.body;
    expect(bundle.format).toBe('starup.eval-gate/v1');
    expect(bundle.workspaceName).toBe('评测工作区 ws-gate-http');
    expect(bundle.exportedAt).toBe(clock);
    expect(bundle.harnessVersion).toBe(readHarnessVersion());
    expect(bundle.payloadHash).toMatch(/^[0-9a-f]{64}$/);
    expect(bundle.baseline).toEqual({
      runId,
      source: 'previous',
      capturedAt: finished.endedAt,
      total: 1,
      passed: 1,
      failed: 0,
      error: 0,
      skipped: 0,
    });
    expect(bundle.cases).toEqual([
      {
        caseId,
        title: 'HTTP 门禁用例',
        description: '接口导出的用例',
        command: 'cmd:pass',
        cwd: 'sub',
        timeoutMs: 8000,
        baselineStatus: 'passed',
      },
    ]);
    expect(verifyEvalGateBundle(bundle)).toEqual({ valid: true, expected: bundle.payloadHash, actual: bundle.payloadHash });
    expect(computeEvalGateBundleHash(bundle)).toBe(bundle.payloadHash);
    const parsed = parseEvalGateBundle(JSON.stringify(bundle));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.bundle).toEqual(bundle);
      expect(verifyEvalGateBundle(parsed.bundle).valid).toBe(true);
    }

    // 显式 runId → source=explicit。
    const explicit = await call('GET', `/evals/gate-bundle?workspaceId=${wsId}&runId=${runId}`);
    expect(explicit.status).toBe(200);
    expect(explicit.body.baseline).toMatchObject({ runId, source: 'explicit' });
    expect(explicit.body.cases[0].baselineStatus).toBe('passed');
    expect(verifyEvalGateBundle(explicit.body).valid).toBe(true);

    // 空 runId 视为未传 → previous。
    const blankRun = await call('GET', `/evals/gate-bundle?workspaceId=${wsId}&runId=`);
    expect(blankRun.status).toBe(200);
    expect(blankRun.body.baseline.source).toBe('previous');
    expect(blankRun.body.baseline.runId).toBe(runId);

    // 固定基线后 → pinned 优先。
    const pinnedRes = await call('POST', '/evals/baselines', { workspaceId: wsId, runId });
    expect(pinnedRes.status).toBe(200);
    const pinned = await call('GET', `/evals/gate-bundle?workspaceId=${wsId}`);
    expect(pinned.status).toBe(200);
    expect(pinned.body.baseline).toMatchObject({ runId, source: 'pinned' });
    expect(verifyEvalGateBundle(pinned.body).valid).toBe(true);

    // 停用全部用例 → 400。
    const disabled = await call('PATCH', `/evals/cases/${caseId}`, { enabled: false });
    expect(disabled.status).toBe(200);
    const none = await call('GET', `/evals/gate-bundle?workspaceId=${wsId}`);
    expect(none.status).toBe(400);
    expect(String(none.body.error)).toContain('没有启用的评测用例');
  });

  test('错误路径：缺/空 workspaceId 400、未知工作区 404、无基线 400、不存在/跨工作区/未完成 runId 404/400', async () => {
    // workspaceId 缺失/空白 → 400。
    for (const qs of ['', '?workspaceId=', '?workspaceId=%20%20', '?runId=abc']) {
      const r = await call('GET', `/evals/gate-bundle${qs}`);
      expect(r.status).toBe(400);
      expect(String(r.body.error)).toContain('workspaceId 不能为空');
    }
    // 未知工作区 → 404。
    const unknown = await call('GET', '/evals/gate-bundle?workspaceId=no-such-ws');
    expect(unknown.status).toBe(404);
    expect(String(unknown.body.error)).toContain('工作区不存在');

    // 有新用例但从未完成运行 → 无基线 400。
    const wd2 = mkWorkDir('gate-http2');
    const ws2 = makeWorkspace(store, wd2.root, 'ws-gate-http2');
    const c2 = await call('POST', '/evals/cases', { workspaceId: ws2, title: '第二工作区用例', command: 'cmd:pass' });
    expect(c2.status).toBe(201);
    const noBase = await call('GET', `/evals/gate-bundle?workspaceId=${ws2}`);
    expect(noBase.status).toBe(400);
    expect(String(noBase.body.error)).toContain('尚无已完成的基线运行，无法生成 CI 门禁包');

    // 主工作区：运行中用例 → 未完成的 runId 400。
    const cRun = await call('POST', '/evals/cases', { workspaceId: wsId, title: '运行中用例', command: 'cmd:gated', timeoutMs: 9000 });
    expect(cRun.status).toBe(201);
    const started = await call('POST', '/evals/runs', { workspaceId: wsId });
    expect(started.status).toBe(202);
    const runningId = started.body.runId;
    const during = await call('GET', `/evals/gate-bundle?workspaceId=${wsId}&runId=${runningId}`);
    expect(during.status).toBe(400);
    expect(String(during.body.error)).toContain('只能将已完成的评测运行导出为 CI 门禁包');
    await tick(15);
    gate.resolve();
    const done = await svc.waitForRun(runningId);
    expect(done.status).toBe('completed');

    // 不存在的 runId → 404。
    const noRun = await call('GET', `/evals/gate-bundle?workspaceId=${wsId}&runId=no-such-run`);
    expect(noRun.status).toBe(404);
    expect(String(noRun.body.error)).toContain('基线运行不存在');

    // 完成第二工作区运行：其自身可显式导出；跨工作区借用 runId → 404。
    const started2 = await call('POST', '/evals/runs', { workspaceId: ws2 });
    expect(started2.status).toBe(202);
    const run2Id = started2.body.runId;
    const done2 = await svc.waitForRun(run2Id);
    expect(done2.status).toBe('completed');
    const own = await call('GET', `/evals/gate-bundle?workspaceId=${ws2}&runId=${run2Id}`);
    expect(own.status).toBe(200);
    expect(own.body.baseline).toMatchObject({ runId: run2Id, source: 'explicit' });
    expect(verifyEvalGateBundle(own.body).valid).toBe(true);
    const cross = await call('GET', `/evals/gate-bundle?workspaceId=${wsId}&runId=${run2Id}`);
    expect(cross.status).toBe(404);
    expect(String(cross.body.error)).toContain('基线运行不存在');
    // 第二工作区已完成运行 → 默认导出走 previous。
    const prev2 = await call('GET', `/evals/gate-bundle?workspaceId=${ws2}`);
    expect(prev2.status).toBe(200);
    expect(prev2.body.baseline).toMatchObject({ runId: run2Id, source: 'previous' });
    rmQuiet(wd2.tmp);
  });
});
