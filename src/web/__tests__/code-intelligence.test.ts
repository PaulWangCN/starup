/**
 * 代码智能（LSP 语义诊断 + 影响面）：
 * - code_diagnostics：真实 TS 编译器诊断、max 截断、tsconfig/默认配置、路径越界拒绝、.tsx/.js/非 TS 行为。
 * - code_impact：持久化图/即时构图的反向依赖闭包、深度限制、测试建议、符号入口、空态与错误。
 * - 工具接线与策略：schema、只读子代理白名单、AUTO_TOOLS、assessToolCall 在 chat/delegate 下为 read/auto。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeIndexService } from '../codeIndex';
import {
  buildWorkspaceGraphFresh,
  collectCodeDiagnostics,
  computeCodeImpact,
  renderCodeDiagnostics,
  renderCodeImpact,
  type CodeImpactResult,
} from '../codeIntelligence';
import { AUTO_TOOLS, DEFAULT_AUTONOMY_POLICY, assessToolCall } from '../policy';
import {
  DELEGATE_READONLY_TOOL_NAMES,
  builtinToolDefs,
  executeBuiltinTool,
  isBuiltinToolName,
} from '../tools';

jest.setTimeout(90000);

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup failure in temp dir */
    }
  }
});

function write(root: string, rel: string, text: string): string {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
  return file;
}

function workspace(prefix = 'starup-intel-'): { root: string; ws: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(root);
  const ws = path.join(root, 'workspace');
  fs.mkdirSync(ws, { recursive: true });
  return { root, ws };
}

const TS_CONFIG = {
  compilerOptions: {
    strict: true,
    target: 'ES2022',
    module: 'ES2022',
    moduleResolution: 'Bundler',
    noEmit: true,
    skipLibCheck: true,
  },
  include: ['src/**/*'],
};

function impactWorkspace(): { root: string; ws: string } {
  const fx = workspace('starup-impact-');
  write(
    fx.ws,
    'src/core.ts',
    [
      'export function coreValue(): number {',
      '  return 1;',
      '}',
      'export class Engine {',
      '  start(): number {',
      '    return coreValue();',
      '  }',
      '}',
      '',
    ].join('\n'),
  );
  write(
    fx.ws,
    'src/service.ts',
    [
      "import { coreValue } from './core';",
      'export function service(): number {',
      '  return coreValue() + 1;',
      '}',
      '',
    ].join('\n'),
  );
  write(
    fx.ws,
    'src/adapter.ts',
    ["import { coreValue } from './core';", 'export const adapter = (): number => coreValue();', ''].join('\n'),
  );
  write(
    fx.ws,
    'src/api.ts',
    ["import { service } from './service';", 'export function api(): number {', '  return service();', '}', ''].join('\n'),
  );
  write(
    fx.ws,
    'src/ui.ts',
    ["import { api } from './api';", 'export function renderUi(): number {', '  return api();', '}', ''].join('\n'),
  );
  write(
    fx.ws,
    'src/entry.ts',
    ["import { renderUi } from './ui';", 'export function main(): number {', '  return renderUi();', '}', ''].join('\n'),
  );
  write(
    fx.ws,
    'src/runner.ts',
    ["import { Engine } from './core';", 'export function boot(): number {', '  return new Engine().start();', '}', ''].join('\n'),
  );
  // barrel 再导出：验证符号模式能沿 localImports 传播别名并把 barrelUser 识别为“直接引用者”（距离 1）。
  write(fx.ws, 'src/public.ts', "export { coreValue } from './core';\n");
  write(
    fx.ws,
    'src/barrelUser.ts',
    ["import { coreValue } from './public';", 'export function useViaBarrel(): number {', '  return coreValue();', '}', ''].join('\n'),
  );
  write(fx.ws, 'src/leaf.ts', 'export function leaf(): number {\n  return 0;\n}\n');
  write(
    fx.ws,
    'src/__tests__/core.test.ts',
    ["import { coreValue } from '../core';", 'export const result = coreValue();', ''].join('\n'),
  );
  write(
    fx.ws,
    'src/__tests__/service.test.ts',
    ["import { service } from '../service';", 'export const result = service();', ''].join('\n'),
  );
  // 不导入任何文件、仅靠 basename 关联直接依赖方 adapter.ts 的测试文件。
  write(fx.ws, 'src/adapter.spec.ts', "export const marker = 'adapter spec';\n");
  return fx;
}

describe('code_diagnostics：真实 TypeScript 语法/类型诊断', () => {
  test('报出类型错误 TS2322，路径/行列/严重级别正确，不误报干净文件；无 tsconfig 走默认选项', () => {
    const { ws } = workspace();
    write(ws, 'src/good.ts', 'export function add(a: number, b: number): number {\n  return a + b;\n}\n');
    write(
      ws,
      'src/bad.ts',
      [
        'export function greet(name: string): number {',
        "  return 'oops';",
        '}',
        '',
        'export const ratio: number = "bad";',
        '',
      ].join('\n'),
    );

    const res = collectCodeDiagnostics(ws);
    expect(res.status).toBe('ok');
    expect(res.usedDefaultConfig).toBe(true);
    expect(res.configPath).toBeNull();
    expect(res.limit).toBe(100);
    expect(res.truncated).toBe(false);
    expect(res.filesChecked).toBeGreaterThanOrEqual(2);
    expect(res.errors).toBeGreaterThanOrEqual(2);
    expect(res.total).toBe(res.diagnostics.length);

    const typeErrors = res.diagnostics.filter((d) => d.code === 'TS2322');
    const greetErr = typeErrors.find((d) => d.file === 'src/bad.ts' && d.line === 2);
    expect(greetErr).toBeDefined();
    expect(greetErr!.severity).toBe('error');
    expect(greetErr!.column).toBeGreaterThan(0);
    expect(greetErr!.message).toContain('string');
    const ratioErr = typeErrors.find((d) => d.file === 'src/bad.ts' && d.line === 5);
    expect(ratioErr).toBeDefined();
    expect(ratioErr!.message).toContain('number');
    expect(res.diagnostics.some((d) => d.file === 'src/good.ts')).toBe(false);
    // 永远只输出相对路径
    expect(res.diagnostics.every((d) => !path.isAbsolute(d.file) && !d.file.includes('\\'))).toBe(true);

    const text = renderCodeDiagnostics(res);
    expect(text).toMatch(/src\/bad\.ts:2:\d+ TS2322 error/);
    expect(text).toContain('配置：默认 TypeScript 选项（无 tsconfig.json）');
    expect(text).toContain('说明：');
    expect(text).toContain('未找到 tsconfig.json');
    expect(text).not.toContain('src/good.ts:');
  });

  test('干净 tsconfig 项目无诊断，render 给出明确“无诊断”说明', () => {
    const { ws } = workspace();
    write(ws, 'tsconfig.json', JSON.stringify(TS_CONFIG, null, 2));
    write(ws, 'src/good.ts', 'export const n: number = 1;\nexport function add(a: number, b: number): number {\n  return a + b;\n}\n');

    const res = collectCodeDiagnostics(ws);
    expect(res.status).toBe('ok');
    expect(res.usedDefaultConfig).toBe(false);
    expect(path.basename(res.configPath || '')).toBe('tsconfig.json');
    expect(res.total).toBe(0);
    expect(res.errors).toBe(0);
    expect(res.warnings).toBe(0);
    expect(res.diagnostics).toEqual([]);
    expect(res.truncated).toBe(false);
    expect(res.filesChecked).toBe(1);
    const text = renderCodeDiagnostics(res);
    expect(text).toContain('配置：tsconfig.json');
    expect(text).toContain('无诊断：已检查的文件中未发现 TypeScript 语法/类型诊断。');

    const scoped = collectCodeDiagnostics(ws, { path: 'src/good.ts' });
    expect(scoped.status).toBe('ok');
    expect(scoped.path).toBe('src/good.ts');
    expect(scoped.scope).toBe('src/good.ts');
    expect(scoped.filesChecked).toBe(1);
    expect(scoped.total).toBe(0);
  });

  test('max 截断：total/errors 统计完整，diagnostics 只展示前 max 条，render 标记已截断', () => {
    const { ws } = workspace();
    write(
      ws,
      'src/many.ts',
      [
        "export const a: number = 'a';",
        "export const b: number = 'b';",
        "export const c: number = 'c';",
        "export const d: number = 'd';",
        '',
      ].join('\n'),
    );
    const res = collectCodeDiagnostics(ws, { max: 2 });
    expect(res.status).toBe('ok');
    expect(res.limit).toBe(2);
    expect(res.total).toBeGreaterThanOrEqual(4);
    expect(res.errors).toBe(res.total);
    expect(res.diagnostics).toHaveLength(2);
    expect(res.diagnostics.map((d) => d.line)).toEqual([1, 2]);
    expect(res.truncated).toBe(true);
    expect(res.filesTruncated).toBe(false);

    const text = renderCodeDiagnostics(res);
    expect(text).toContain(`诊断列表（展示 2/${res.total} 条，max=2）`);
    expect(text).toContain(`…已截断：共 ${res.total} 条，只展示前 2 条`);
    expect(text).toContain('TS2322 error');

    // 上限钳制：max 超过 500 时按 500 记录 limit；负数按 1。
    const high = collectCodeDiagnostics(ws, { path: 'src/many.ts', max: 9999 });
    expect(high.limit).toBe(500);
    expect(high.diagnostics).toHaveLength(high.total);
    expect(high.truncated).toBe(false);
    const low = collectCodeDiagnostics(ws, { path: 'src/many.ts', max: -3 });
    expect(low.limit).toBe(1);
    expect(low.diagnostics).toHaveLength(1);
    expect(low.truncated).toBe(true);
  });

  test('越界/绝对路径/不存在路径/符号链接逃逸全部拒绝，不读取工作区外文件', () => {
    const { root, ws } = workspace();
    write(ws, 'src/a.ts', 'export const a = 1;\n');
    write(path.join(root, 'outside'), 'secret.ts', "export const leaked: number = 'x';\n");

    expect(() => collectCodeDiagnostics(ws, { path: '../outside/secret.ts' })).toThrow(/路径越界/);
    expect(() => collectCodeDiagnostics(ws, { path: 'src/../../outside/secret.ts' })).toThrow(/路径越界/);
    const abs = path.join(root, 'outside', 'secret.ts');
    expect(() => collectCodeDiagnostics(ws, { path: abs })).toThrow(/相对路径/);
    expect(() => collectCodeDiagnostics(ws, { path: 'src/missing.ts' })).toThrow(/路径不存在/);

    const link = path.join(ws, 'linked');
    let linked = false;
    try {
      fs.symlinkSync(path.join(root, 'outside'), link, process.platform === 'win32' ? 'junction' : 'dir');
      linked = true;
    } catch {
      // Windows 无权限或文件系统不支持时跳过符号链接子断言（其它越界断言已覆盖）。
    }
    if (linked) {
      expect(() => collectCodeDiagnostics(ws, { path: 'linked/secret.ts' })).toThrow(/越界/);
    }

    // 整个工作区扫描只包含 ws 内文件，绝不会因为 cwd 的父目录存在 secret.ts 而泄漏。
    const full = collectCodeDiagnostics(ws);
    expect(full.status).toBe('ok');
    expect(full.diagnostics.every((d) => d.file === 'src/a.ts' || d.file.startsWith('src/'))).toBe(true);
    expect(full.diagnostics.some((d) => d.file.includes('secret') || d.message.includes('leaked'))).toBe(false);
  });

  test('tsconfig 的 include/exclude 生效；显式 path 指向被排除目录时按 exclude 过滤，显式文件可单独诊断', () => {
    const { ws } = workspace();
    write(
      ws,
      'tsconfig.json',
      JSON.stringify(
        { ...TS_CONFIG, exclude: ['src/generated'] },
        null,
        2,
      ),
    );
    write(ws, 'src/ok.ts', 'export const ok: number = 1;\n');
    write(ws, 'src/generated/bad.ts', "export const bad: number = 'x';\n");

    const whole = collectCodeDiagnostics(ws);
    expect(whole.status).toBe('ok');
    expect(whole.filesChecked).toBe(1);
    expect(whole.total).toBe(0);
    expect(whole.diagnostics).toEqual([]);

    const excludedDir = collectCodeDiagnostics(ws, { path: 'src/generated' });
    expect(excludedDir.status).toBe('no-files');
    expect(excludedDir.message).toMatch(/^无诊断：/);
    const emptyText = renderCodeDiagnostics(excludedDir);
    expect(emptyText).toContain('无诊断：');

    const explicitFile = collectCodeDiagnostics(ws, { path: 'src/generated/bad.ts' });
    expect(explicitFile.status).toBe('ok');
    expect(explicitFile.total).toBe(1);
    expect(explicitFile.diagnostics[0]).toMatchObject({
      file: 'src/generated/bad.ts',
      line: 1,
      code: 'TS2322',
      severity: 'error',
    });
  });

  test('.tsx 类型错误可报出；.js 在 checkJs=false 下只报语法错误；非 TS 源文件返回明确“无诊断”', () => {
    const { ws } = workspace();
    write(ws, 'src/view.tsx', "export const title: number = 'wrong';\n");
    write(ws, 'src/legacy.js', "export const count = 1;\nexport const label = 'ok';\n");
    write(ws, 'src/broken.js', 'export const total = ;\n');
    write(ws, 'notes.md', '# not code\n');

    const res = collectCodeDiagnostics(ws);
    expect(res.status).toBe('ok');
    expect(res.usedDefaultConfig).toBe(true);
    expect(res.diagnostics.some((d) => d.file === 'src/view.tsx' && d.code === 'TS2322' && d.severity === 'error')).toBe(true);
    expect(res.diagnostics.some((d) => d.file === 'src/legacy.js')).toBe(false);
    expect(res.diagnostics.some((d) => d.file === 'src/broken.js' && d.severity === 'error')).toBe(true);

    const jsOnly = collectCodeDiagnostics(ws, { path: 'src/legacy.js' });
    expect(jsOnly.status).toBe('ok');
    expect(jsOnly.filesChecked).toBe(1);
    expect(jsOnly.total).toBe(0);

    const md = collectCodeDiagnostics(ws, { path: 'notes.md' });
    expect(md.status).toBe('not-applicable');
    expect(md.diagnostics).toEqual([]);
    expect(md.message).toMatch(/^无诊断：notes\.md 不是 TypeScript\/JavaScript 源码文件/);
    expect(renderCodeDiagnostics(md)).toContain('无诊断：notes.md');
  });
});

describe('code_impact：反向依赖闭包、测试建议与符号入口', () => {
  test('A→B→C 链：按距离分组、深度限制与溢出提示、闭包内测试与 basename 关联建议', () => {
    const fx = impactWorkspace();
    const fresh = buildWorkspaceGraphFresh(fx.ws);
    expect(fresh.files).toBeGreaterThanOrEqual(12);
    expect(fresh.root).toBe(fs.realpathSync.native(fx.ws));

    const res = computeCodeImpact(fresh.graph, fresh.root, { file: './src/core.ts' });
    expect(res.graphSource).toBe('provided');
    expect(res.targetKind).toBe('file');
    expect(res.targetFile).toBe('src/core.ts');
    expect(res.depth).toBe(2);
    expect(res.includeTests).toBe(true);
    expect(res.graphFiles).toBe(fresh.files);

    const byFile = new Map(res.affected.map((a) => [a.file, a]));
    // 距离 1：直接导入 core 的文件（含测试）
    for (const f of ['src/service.ts', 'src/adapter.ts', 'src/runner.ts', 'src/public.ts', 'src/__tests__/core.test.ts']) {
      expect(byFile.get(f)?.distance).toBe(1);
    }
    // 距离 2：传递依赖
    for (const f of ['src/api.ts', 'src/barrelUser.ts', 'src/__tests__/service.test.ts']) {
      expect(byFile.get(f)?.distance).toBe(2);
    }
    // 距离 3/4 超出默认深度
    expect(byFile.has('src/ui.ts')).toBe(false);
    expect(byFile.has('src/entry.ts')).toBe(false);
    // 无关文件不在闭包
    expect(byFile.has('src/leaf.ts')).toBe(false);
    expect(byFile.has('src/adapter.spec.ts')).toBe(false);
    // 距离非递减
    const distances = res.affected.map((a) => a.distance);
    expect(distances).toEqual([...distances].sort((a, b) => a - b));
    // 依赖来源（via）：直接导入 core.ts:1，传递导入 service.ts:1
    expect(byFile.get('src/service.ts')!.via.some((v) => v.kind === 'import' && v.through === 'src/core.ts' && v.line === 1)).toBe(true);
    expect(byFile.get('src/api.ts')!.via.some((v) => v.kind === 'import' && v.through === 'src/service.ts' && v.line === 1)).toBe(true);
    expect(byFile.get('src/__tests__/core.test.ts')!.isTest).toBe(true);
    expect(byFile.get('src/service.ts')!.isTest).toBe(false);
    expect(res.truncatedDepth).toBe(true);
    expect(res.deeperFiles).toBeGreaterThanOrEqual(1);

    // 测试建议：闭包内测试（距离优先）+ basename 关联直接依赖方但不在闭包里的 adapter.spec.ts
    const suggestions = new Map(res.testSuggestions.map((s) => [s.file, s]));
    const coreTest = suggestions.get('src/__tests__/core.test.ts');
    expect(coreTest).toBeDefined();
    expect(coreTest!.distance).toBe(1);
    expect(coreTest!.reasons).toContain('影响闭包内测试（距离 1）');
    expect(suggestions.get('src/__tests__/service.test.ts')!.distance).toBe(2);
    const adapterSpec = suggestions.get('src/adapter.spec.ts');
    expect(adapterSpec).toBeDefined();
    expect(adapterSpec!.distance).toBeNull();
    expect(adapterSpec!.reasons.some((r) => r.includes('basename 关联') && r.includes('src/adapter.ts'))).toBe(true);
    expect(suggestions.has('src/runner.ts')).toBe(false);
    expect(res.testsTruncated).toBe(false);
    expect(res.testSuggestionTotal).toBe(res.testSuggestions.length);

    const text = renderCodeImpact(res);
    expect(text).toContain('代码影响面：文件 src/core.ts');
    expect(text).toContain('### 距离 1（直接依赖方）');
    expect(text).toContain('### 距离 2（传递依赖方）');
    expect(text).toContain('— 导入 src/core.ts:L1');
    expect(text).toContain('src/__tests__/core.test.ts（测试）');
    expect(text).toContain('…已达 depth=2 上限，仍有');
    expect(text).toContain('### 测试建议');
    expect(text).toContain('src/adapter.spec.ts（命名关联）');
    expect(text).toContain('影响闭包内测试');
    expect(text).not.toContain('src/ui.ts');
  });

  test('depth 上限 5、depth=0 仅定位；includeTests=false 排除测试与建议', () => {
    const fx = impactWorkspace();
    const fresh = buildWorkspaceGraphFresh(fx.ws);

    const deeper = computeCodeImpact(fresh.graph, fresh.root, { file: 'src/core.ts', depth: 3 });
    expect(deeper.depth).toBe(3);
    const d3 = new Map(deeper.affected.map((a) => [a.file, a.distance]));
    expect(d3.get('src/ui.ts')).toBe(3);
    expect(d3.has('src/entry.ts')).toBe(false);
    expect(deeper.truncatedDepth).toBe(true);
    expect(deeper.deeperFiles).toBeGreaterThanOrEqual(1);

    const clamped = computeCodeImpact(fresh.graph, fresh.root, { file: 'src/core.ts', depth: 99 });
    expect(clamped.depth).toBe(5);
    const c5 = new Map(clamped.affected.map((a) => [a.file, a.distance]));
    expect(c5.get('src/ui.ts')).toBe(3);
    expect(c5.get('src/entry.ts')).toBe(4);
    expect(clamped.truncatedDepth).toBe(false);
    expect(clamped.deeperFiles).toBe(0);

    const zero = computeCodeImpact(fresh.graph, fresh.root, { file: 'src/core.ts', depth: 0 });
    expect(zero.depth).toBe(0);
    expect(zero.affected).toEqual([]);
    expect(zero.truncatedDepth).toBe(true);
    expect(zero.deeperFiles).toBeGreaterThanOrEqual(1);
    // depth=0 不展开依赖方，因此没有直接依赖方可供 basename 命名关联；只保留种子自身的测试。
    expect(zero.testSuggestions.map((s) => s.file)).toEqual(['src/__tests__/core.test.ts']);
    expect(zero.testSuggestions[0].reasons).toContain('basename 关联：对应 src/core.ts');
    expect(zero.testSuggestions.map((s) => s.file)).not.toContain('src/adapter.spec.ts');
    const zeroText = renderCodeImpact(zero);
    expect(zeroText).toContain('depth=0 仅定位目标');
    expect(zeroText).toContain('未发现依赖方/测试');

    const noTests = computeCodeImpact(fresh.graph, fresh.root, { file: 'src/core.ts', depth: 5, includeTests: false });
    expect(noTests.includeTests).toBe(false);
    expect(noTests.affected.length).toBeGreaterThan(0);
    expect(noTests.affected.every((a) => !a.isTest)).toBe(true);
    expect(noTests.affected.some((a) => a.file === 'src/__tests__/core.test.ts')).toBe(false);
    expect(noTests.affected.some((a) => a.file === 'src/entry.ts')).toBe(true);
    expect(noTests.testSuggestions).toEqual([]);
    expect(noTests.testSuggestionTotal).toBe(0);
    expect(noTests.notes.join('\n')).toContain('includeTests=false');
    const noTestsText = renderCodeImpact(noTests);
    expect(noTestsText).toContain('未生成测试建议（includeTests=false，测试文件已排除）');
  });

  test('符号入口：定位定义文件与直接引用者，再沿反向 import 闭包展开；支持 Class.method 和 file+symbol', () => {
    const fx = impactWorkspace();
    const fresh = buildWorkspaceGraphFresh(fx.ws);

    const sym = computeCodeImpact(fresh.graph, fresh.root, { symbol: 'coreValue' });
    expect(sym.targetKind).toBe('symbol');
    expect(sym.symbol).toBe('coreValue');
    expect(sym.targetFile).toBeNull();
    expect(sym.definitions).toHaveLength(1);
    expect(sym.definitions[0]).toMatchObject({ name: 'coreValue', kind: 'function', file: 'src/core.ts', line: 1, exported: true });
    expect(sym.definitions[0].signature).toContain('coreValue');

    const byFile = new Map(sym.affected.map((a) => [a.file, a]));
    // 直接引用者：service.ts 同行调用 coreValue；barrelUser.ts 经再导出别名传播，距离 1（而非 2）
    for (const f of ['src/service.ts', 'src/__tests__/core.test.ts', 'src/barrelUser.ts']) {
      expect(byFile.get(f)?.distance).toBe(1);
    }
    expect(byFile.get('src/service.ts')!.via.some((v) => v.kind === 'reference')).toBe(true);
    expect(byFile.get('src/barrelUser.ts')!.via.some((v) => v.kind === 'reference')).toBe(true);
    // 直接引用者 service.ts 的导入方（api.ts）距离 2
    expect(byFile.get('src/api.ts')?.distance).toBe(2);
    expect(byFile.has('src/ui.ts')).toBe(false);
    // 模块只导入 Engine（不是 coreValue）的 runner.ts 是 core.ts 的导入方，经 import 边距离 1
    expect(byFile.get('src/runner.ts')?.distance).toBe(1);

    const symText = renderCodeImpact(sym);
    expect(symText).toContain('代码影响面：符号 coreValue（定义：src/core.ts:1）');
    expect(symText).toContain('### 定义位置');
    expect(symText).toContain('引用 coreValue');
    expect(symText).toContain('src/adapter.spec.ts（命名关联）');

    // Class.method：方法定义被解析为 Engine.start，使用 Engine 的 runner.ts 在距离 1
    const method = computeCodeImpact(fresh.graph, fresh.root, { symbol: 'Engine.start' });
    expect(method.definitions[0]?.name).toBe('Engine.start');
    expect(method.definitions[0]?.file).toBe('src/core.ts');
    expect(method.definitions[0]?.kind).toBe('method');
    const methodMap = new Map(method.affected.map((a) => [a.file, a]));
    expect(methodMap.get('src/runner.ts')?.distance).toBe(1);
    expect(renderCodeImpact(method)).toContain('代码影响面：符号 Engine.start');

    // file + symbol：先在指定文件内查找
    const scoped = computeCodeImpact(fresh.graph, fresh.root, { file: 'src/core.ts', symbol: 'coreValue' });
    expect(scoped.targetFile).toBe('src/core.ts');
    expect(scoped.definitions.every((d) => d.file === 'src/core.ts')).toBe(true);
    expect(scoped.affected.some((a) => a.file === 'src/service.ts' && a.distance === 1)).toBe(true);
    expect(scoped.notes.join('\n')).not.toContain('已按全局符号解析');

    // file + symbol：指定文件内没有该符号时回退全局并说明
    const fallback = computeCodeImpact(fresh.graph, fresh.root, { file: 'src/service.ts', symbol: 'coreValue' });
    expect(fallback.definitions[0]?.file).toBe('src/core.ts');
    expect(fallback.targetFile).toBe('src/service.ts');
    expect(fallback.notes.join('\n')).toContain('未在 src/service.ts 内定义，已按全局符号解析');
  });

  test('无影响空态与错误路径：未发现依赖方/测试；未知文件/符号/缺参/越界报错', () => {
    const fx = impactWorkspace();
    const fresh = buildWorkspaceGraphFresh(fx.ws);

    const leaf = computeCodeImpact(fresh.graph, fresh.root, { file: 'src/leaf.ts' });
    expect(leaf.affected).toEqual([]);
    expect(leaf.testSuggestions).toEqual([]);
    expect(leaf.truncatedDepth).toBe(false);
    const leafText = renderCodeImpact(leaf);
    expect(leafText).toContain('未发现依赖方/测试：没有已索引文件导入 src/leaf.ts');
    expect(leafText).toContain('未发现相关测试');

    const noSymbolRef = computeCodeImpact(fresh.graph, fresh.root, { symbol: 'leaf' });
    expect(noSymbolRef.affected).toEqual([]);
    expect(renderCodeImpact(noSymbolRef)).toContain('未发现依赖方/测试：');

    expect(() => computeCodeImpact(fresh.graph, fresh.root, {})).toThrow(/需要 file/);
    expect(() => computeCodeImpact(fresh.graph, fresh.root, { file: '../outside.ts' })).toThrow(/相对路径/);
    expect(() => computeCodeImpact(fresh.graph, fresh.root, { file: 'src/missing.ts' })).toThrow(/文件不在代码图谱中/);
    expect(() => computeCodeImpact(fresh.graph, fresh.root, { symbol: 'doesNotExist' })).toThrow(/未在代码图谱中找到符号/);
    expect(() => computeCodeImpact(fresh.graph, fresh.root, { file: 'src/service.ts', symbol: 'doesNotExist' })).toThrow(/均未找到符号/);

    // 无索引回落：buildWorkspaceGraphFresh 有文件数上限并写说明
    const tiny = buildWorkspaceGraphFresh(fx.ws, { maxFiles: 3 });
    expect(tiny.files).toBe(3);
    expect(tiny.truncated).toBe(true);
    expect(tiny.notes.join('\n')).toContain('即时构图达到上限');
  });

  test('CodeIndexService.impact：使用持久化图谱（graphSource=index），默认深度与钳制、错误不吞', async () => {
    const fx = impactWorkspace();
    const svc = new CodeIndexService(path.join(fx.root, 'code-index-data'));
    try {
      const res: CodeImpactResult = svc.impact(fx.ws, { file: 'src/core.ts' });
      expect(res.graphSource).toBe('index');
      expect(res.targetFile).toBe('src/core.ts');
      expect(res.depth).toBe(2);
      expect(res.graphFiles).toBeGreaterThanOrEqual(12);
      expect(res.affected.some((a) => a.file === 'src/service.ts' && a.distance === 1)).toBe(true);
      expect(res.affected.some((a) => a.file === 'src/adapter.spec.ts')).toBe(false);
      expect(res.testSuggestions.some((s) => s.file === 'src/adapter.spec.ts')).toBe(true);
      expect(res.tookMs).toBeGreaterThanOrEqual(0);

      const clamped = svc.impact(fx.ws, { file: 'src/core.ts', depth: 99 });
      expect(clamped.depth).toBe(5);
      expect(clamped.affected.some((a) => a.file === 'src/entry.ts' && a.distance === 4)).toBe(true);

      const sym = svc.impact(fx.ws, { symbol: 'coreValue' });
      expect(sym.graphSource).toBe('index');
      expect(sym.affected.some((a) => a.file === 'src/service.ts' && a.distance === 1)).toBe(true);

      // 工作区文件更新后，显式 sync 增量更新；随后 impact 直接使用新图谱（不依赖图片段缓存）
      write(
        fx.ws,
        'src/late.ts',
        ["import { leaf } from './leaf';", 'export const late = (): number => leaf();', ''].join('\n'),
      );
      await svc.sync(fx.ws, { force: true });
      const after = svc.impact(fx.ws, { file: 'src/leaf.ts', depth: 1 });
      expect(after.affected.map((a) => a.file)).toContain('src/late.ts');
      expect(after.affected.find((a) => a.file === 'src/late.ts')?.distance).toBe(1);

      expect(() => svc.impact(fx.ws, { file: '../escape.ts' })).toThrow(/相对路径/);
    } finally {
      svc.close();
    }
  });
});

describe('工具接线与策略', () => {
  test('builtinToolDefs / 白名单 / AUTO_TOOLS / isBuiltinToolName / assessToolCall', () => {
    const defs = builtinToolDefs();
    const diagDef = defs.find((d) => d.function.name === 'code_diagnostics');
    const impactDef = defs.find((d) => d.function.name === 'code_impact');
    expect(diagDef).toBeDefined();
    expect(impactDef).toBeDefined();

    const diagParams = diagDef!.function.parameters as any;
    const diagProps = diagParams.properties || {};
    expect(Object.keys(diagProps).sort()).toEqual(['max', 'path']);
    expect(diagProps.max.type).toBe('integer');
    expect(diagParams.required ?? []).toEqual([]);
    const impactParams = impactDef!.function.parameters as any;
    const impactProps = impactParams.properties || {};
    expect(Object.keys(impactProps).sort()).toEqual(['depth', 'file', 'includeTests', 'symbol']);
    expect(impactProps.includeTests.type).toBe('boolean');
    expect(impactParams.required ?? []).toEqual([]);
    // 中文说明包含用途、参数与边界
    expect(diagDef!.function.description).toContain('tsconfig');
    expect(diagDef!.function.description).toContain('path');
    expect(diagDef!.function.description).toContain('max');
    expect(impactDef!.function.description).toContain('symbol');
    expect(impactDef!.function.description).toContain('includeTests');

    for (const name of ['code_diagnostics', 'code_impact']) {
      expect(DELEGATE_READONLY_TOOL_NAMES.has(name)).toBe(true);
      expect(isBuiltinToolName(name)).toBe(true);
      expect(AUTO_TOOLS.has(name)).toBe(true);
      const args = name === 'code_diagnostics' ? { path: 'src/a.ts' } : { file: 'src/a.ts', symbol: 'run' };
      for (const mode of ['chat', 'step', 'plan', 'review', 'delegate'] as const) {
        const verdict = assessToolCall(name, args, mode, DEFAULT_AUTONOMY_POLICY);
        expect(verdict.category).toBe('read');
        expect(verdict.effect).toBe('auto');
        expect(verdict.risk).toBe('low');
        expect(verdict.hardDeny).toBeUndefined();
        expect(verdict.actionKey).toContain(name);
      }
      const permissive: any = { read: 'ask', write: 'auto', exec: 'auto', network: 'auto', publish: 'auto', secrets: 'auto', delete: 'auto' };
      const chatEvenRestricted = assessToolCall(name, args, 'chat', permissive);
      expect(chatEvenRestricted.category).toBe('read');
      expect(chatEvenRestricted.effect).toBe('auto');
      const delegatePermissive = assessToolCall(name, args, 'delegate', permissive);
      expect(delegatePermissive.category).toBe('read');
      expect(delegatePermissive.effect).toBe('auto');
    }
    const delegateVerdict = assessToolCall('code_impact', { file: 'src/core.ts' }, 'delegate', DEFAULT_AUTONOMY_POLICY);
    expect(delegateVerdict.target).toBe('src/core.ts');
  });

  test('executeBuiltinTool(code_diagnostics)：真实诊断成功返回，非法参数/越界路径失败', async () => {
    const { ws } = workspace('starup-intel-tool-');
    write(ws, 'src/bad.ts', "export const value: number = 'oops';\n");
    write(ws, 'src/ok.ts', 'export const ok: number = 1;\n');

    const res = await executeBuiltinTool('code_diagnostics', {}, { cwd: ws } as any);
    expect(res.success).toBe(true);
    expect(res.result).toContain('src/bad.ts:1:');
    expect(res.result).toContain('TS2322 error');
    expect(res.metadata).toMatchObject({ status: 'ok', limit: 100, truncated: false });
    expect(res.metadata!.errors).toBeGreaterThanOrEqual(1);
    expect(res.metadata!.filesChecked).toBeGreaterThanOrEqual(2);

    const scoped = await executeBuiltinTool('code_diagnostics', { path: 'src/ok.ts', max: 5 }, { cwd: ws } as any);
    expect(scoped.success).toBe(true);
    expect(scoped.metadata).toMatchObject({ status: 'ok', limit: 5, totalDiagnostics: 0 });
    expect(scoped.result).toContain('无诊断：');

    const escaped = await executeBuiltinTool('code_diagnostics', { path: '../outside.ts' }, { cwd: ws } as any);
    expect(escaped.success).toBe(false);
    expect(escaped.error).toMatch(/越界|相对路径/);
    const missing = await executeBuiltinTool('code_diagnostics', { path: 'src/nope.ts' }, { cwd: ws } as any);
    expect(missing.success).toBe(false);
    expect(missing.error).toContain('不存在');
    const badMax = await executeBuiltinTool('code_diagnostics', { max: 'ten' }, { cwd: ws } as any);
    expect(badMax.success).toBe(false);
    expect(badMax.error).toContain('max');
    const badPath = await executeBuiltinTool('code_diagnostics', { path: 123 }, { cwd: ws } as any);
    expect(badPath.success).toBe(false);
    expect(badPath.error).toContain('path');
  });

  test('executeBuiltinTool(code_impact)：优先注入的 codeIndex.impact；未注入/旧运行时按工作区即时构图兜底', async () => {
    const fx = impactWorkspace();
    write(fx.ws, 'src/tool-only.ts', 'export const toolOnly = 1;\n');

    const injected = {
      search: jest.fn(),
      references: jest.fn(),
      context: jest.fn(),
      impact: jest.fn((args: any) => ({ success: true, result: `impact-injected:${args.file || args.symbol || ''}` })),
    };
    const viaRuntime = await executeBuiltinTool(
      'code_impact',
      { file: 'src/core.ts', depth: 1 },
      { cwd: fx.ws, codeIndex: injected } as any,
    );
    expect(viaRuntime.success).toBe(true);
    expect(viaRuntime.result).toBe('impact-injected:src/core.ts');
    expect(injected.impact).toHaveBeenCalledWith({ file: 'src/core.ts', depth: 1 });
    expect(injected.search).not.toHaveBeenCalled();
    expect(injected.references).not.toHaveBeenCalled();
    expect(injected.context).not.toHaveBeenCalled();

    // 未注入 codeIndex（无运行时）→ 即时构图兜底
    const fresh = await executeBuiltinTool('code_impact', { file: 'src/core.ts', depth: 2 }, { cwd: fx.ws } as any);
    expect(fresh.success).toBe(true);
    expect(fresh.result).toContain('代码影响面：文件 src/core.ts');
    expect(fresh.result).toContain('### 距离 1（直接依赖方）');
    expect(fresh.result).toContain('src/service.ts');
    expect(fresh.result).toContain('src/adapter.spec.ts（命名关联）');
    expect(fresh.result).toContain('影响闭包内测试');
    expect(fresh.result).not.toContain('src/ui.ts');
    expect(fresh.metadata).toMatchObject({ graphSource: 'fresh', truncatedDepth: true });
    expect(fresh.metadata!.graphFiles).toBeGreaterThanOrEqual(13);

    // 旧运行时对象没有 impact 回调 → 同样走兜底
    const legacy = { search: jest.fn(), references: jest.fn(), context: jest.fn() };
    const viaLegacy = await executeBuiltinTool('code_impact', { file: 'src/leaf.ts' }, { cwd: fx.ws, codeIndex: legacy } as any);
    expect(viaLegacy.success).toBe(true);
    expect(viaLegacy.result).toContain('未发现依赖方/测试：没有已索引文件导入 src/leaf.ts');
    expect(viaLegacy.result).toContain('未发现相关测试');
    expect(viaLegacy.metadata).toMatchObject({ graphSource: 'fresh', affected: 0, testSuggestions: 0 });

    // 符号入口走工具层
    const sym = await executeBuiltinTool('code_impact', { symbol: 'coreValue', depth: 1 }, { cwd: fx.ws } as any);
    expect(sym.success).toBe(true);
    expect(sym.result).toContain('代码影响面：符号 coreValue（定义：src/core.ts:1）');
    expect(sym.result).toContain('### 定义位置');
    expect(sym.result).toContain('src/barrelUser.ts');

    // 参数校验：缺 file/symbol、类型错误、未知文件/符号均返回清晰错误
    const noArgs = await executeBuiltinTool('code_impact', {}, { cwd: fx.ws } as any);
    expect(noArgs.success).toBe(false);
    expect(noArgs.error).toMatch(/file.*symbol|需要 file/);
    const badFile = await executeBuiltinTool('code_impact', { file: 42 }, { cwd: fx.ws } as any);
    expect(badFile.success).toBe(false);
    expect(badFile.error).toContain('file');
    const badSymbol = await executeBuiltinTool('code_impact', { symbol: ['coreValue'] }, { cwd: fx.ws } as any);
    expect(badSymbol.success).toBe(false);
    expect(badSymbol.error).toContain('symbol');
    const badDepth = await executeBuiltinTool('code_impact', { file: 'src/core.ts', depth: '2' }, { cwd: fx.ws } as any);
    expect(badDepth.success).toBe(false);
    expect(badDepth.error).toContain('depth');
    const badTests = await executeBuiltinTool('code_impact', { file: 'src/core.ts', includeTests: 'yes' }, { cwd: fx.ws } as any);
    expect(badTests.success).toBe(false);
    expect(badTests.error).toContain('includeTests');
    const unknownFile = await executeBuiltinTool('code_impact', { file: 'src/nope.ts' }, { cwd: fx.ws } as any);
    expect(unknownFile.success).toBe(false);
    expect(unknownFile.error).toContain('文件不在代码图谱中');
    const unknownSymbol = await executeBuiltinTool('code_impact', { symbol: 'noSuchSymbol' }, { cwd: fx.ws } as any);
    expect(unknownSymbol.success).toBe(false);
    expect(unknownSymbol.error).toContain('未在代码图谱中找到符号');
    const escaped = await executeBuiltinTool('code_impact', { file: '../outside.ts' }, { cwd: fx.ws } as any);
    expect(escaped.success).toBe(false);
    expect(escaped.error).toMatch(/相对路径|代码图谱/);
  });
});
