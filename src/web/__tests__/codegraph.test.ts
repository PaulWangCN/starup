/**
 * 代码图谱 / 本地代码索引：
 * - 引擎：首次构建、增量同步、符号/文本/正则搜索、引用影响面、上下文、仓库地图、图谱聚合、优先级设置。
 * - 工具与权限：内置工具声明与只读子代理白名单；工具集过滤、运行时统计、只读限制。
 * - HTTP API：状态/重建/同步/配置/图谱/搜索与错误处理。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { CodeIndexService } from '../codeIndex';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';
import { createWebApp } from '../app';
import {
  builtinToolDefs,
  DELEGATE_READONLY_TOOL_NAMES,
  executeBuiltinTool,
  isBuiltinToolName,
} from '../tools';
import { assessToolCall, DEFAULT_AUTONOMY_POLICY } from '../policy';

jest.setTimeout(60000);

function write(root: string, rel: string, text: string): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function makeProject(root: string): void {
  write(
    root,
    'src/math.ts',
    [
      '/** 数学工具集合 */',
      'export function add(a: number, b: number): number {',
      '  return a + b;',
      '}',
      'export function multiply(a: number, b: number): number {',
      '  return a * b;',
      '}',
      'export class Calculator {',
      '  sum(a: number, b: number): number {',
      '    return add(a, b);',
      '  }',
      '}',
      '',
    ].join('\n')
  );
  write(
    root,
    'src/app.ts',
    [
      "import { add, Calculator } from './math';",
      '',
      'const calc = new Calculator();',
      'export function run(): number {',
      '  return add(1, 2) + calc.sum(3, 4);',
      '}',
      'const total = run();',
      'export { add };',
      '',
    ].join('\n')
  );
  write(
    root,
    'src/legacy.js',
    ["// legacy-token-xyz 历史入口", "const { add } = require('./math');", 'module.exports = { add };', ''].join('\n')
  );
  write(root, 'README.md', '# 演示项目\n');
  // 以下目录必须被忽略（不进入索引，也不占用搜索/引用结果）。
  write(root, 'node_modules/fake/index.ts', 'export function add() { return 0; }\nexport const ignoredToken = 1;\n');
  write(root, '.git/config', '[core]\n\trepositoryformatversion = 0\n');
  write(root, 'dist/bundle.js', 'function add() { return 0; }\n');
}

describe('CodeIndexService 本地代码索引', () => {
  let tmp: string;
  let root: string;
  let service: CodeIndexService;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-cg-svc-'));
    root = path.join(tmp, 'repo');
    makeProject(root);
    service = new CodeIndexService(path.join(tmp, 'data'));
  });

  afterEach(() => {
    try {
      service.close();
    } catch {
      /* ignore */
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('状态只读；首次重建生成索引；忽略依赖与产物目录', async () => {
    const before = service.status(root, { workspaceId: 'ws-1', workspaceName: '演示仓库' });
    expect(before.indexed).toBe(false);
    expect(before.files).toBe(0);
    expect(before.workspaceId).toBe('ws-1');
    expect(before.workspaceName).toBe('演示仓库');
    expect(before.settings).toEqual({ enabled: true, indexDir: '' });

    const st = await service.rebuild(root, { workspaceId: 'ws-1', workspaceName: '演示仓库' });
    expect(st.indexed).toBe(true);
    expect(st.files).toBe(3);
    expect(st.symbols).toBeGreaterThanOrEqual(5);
    expect(st.edges).toBeGreaterThanOrEqual(1);
    expect(st.languages.typescript).toBeGreaterThanOrEqual(2);
    expect(st.languages.javascript).toBe(1);
    expect(st.dbBytes).toBeGreaterThan(0);
    expect(st.builtAt).toBeTruthy();
    expect(st.recentActivity.some((a) => a.kind === 'rebuild')).toBe(true);
    expect(st.usage.toolCalls).toBe(0);

    // 搜索不应看到 node_modules / dist 里的同名假定义。
    const r = service.search(root, 'ignoredToken', { record: false });
    expect(r.total).toBe(0);
    const addHits = service.search(root, 'add', { mode: 'symbol', limit: 20, record: false });
    expect(addHits.results.every((h) => !h.file.startsWith('node_modules/') && !h.file.startsWith('dist/'))).toBe(true);
    expect(addHits.results.some((h) => h.file === 'src/math.ts')).toBe(true);
  });

  test('新增、修改、删除文件可增量同步，无需全量重建', async () => {
    const first = await service.rebuild(root, { workspaceId: 'ws-1' });
    expect(first.revision).toBeGreaterThan(0);
    const rev1 = first.revision;

    write(root, 'src/extra.ts', 'export function subtract(a: number, b: number) { return a - b; }\n');
    const added = await service.sync(root, { force: true });
    expect(added.files).toBe(4);
    expect(added.revision).toBeGreaterThan(rev1);
    expect(service.search(root, 'subtract', { mode: 'symbol', record: false }).results[0]?.file).toBe('src/extra.ts');

    write(root, 'src/extra.ts', 'export function subtract(a: number, b: number) { return a - b; }\nexport function triple(x: number) { return x * 3; }\n');
    const changed = await service.sync(root, { force: true });
    expect(changed.files).toBe(4);
    expect(service.search(root, 'triple', { mode: 'symbol', record: false }).results[0]?.symbol?.name).toBe('triple');

    fs.unlinkSync(path.join(root, 'src/extra.ts'));
    const removed = await service.sync(root, { force: true });
    expect(removed.files).toBe(3);
    expect(service.search(root, 'triple', { mode: 'symbol', record: false }).total).toBe(0);

    // 没有变化的同步保持文件数且记录活动。
    const noop = await service.sync(root, { force: true });
    expect(noop.files).toBe(3);
    expect(noop.recentActivity.some((a) => a.text.includes('没有文件变化'))).toBe(true);
  });

  test('对象原型属性名（__proto__、constructor）不会让词法索引失败', async () => {
    write(
      root,
      'src/proto-names.ts',
      [
        'export const shape = { __proto__: null, constructor: 1, toString: 2 };',
        'export function pick(name: string) {',
        '  return (shape as Record<string, unknown>)[name];',
        '}',
        '',
      ].join('\n')
    );
    const st = await service.rebuild(root, { workspaceId: 'ws-1' });
    expect(st.parseErrors).toBe(0);
    const r = service.search(root, 'pick', { mode: 'symbol', record: false });
    expect(r.results[0]?.symbol?.name).toBe('pick');
  });

  test('符号、文本、路径与正则搜索，支持文件过滤与紧凑输出', async () => {
    await service.rebuild(root, { workspaceId: 'ws-1' });
    const sym = service.search(root, 'Calculator', { mode: 'auto', limit: 10, record: true });
    // auto 为混合检索：mode 标为 text，但命中项保留符号类型；精确符号检索用 mode=symbol。
    expect(sym.mode).toBe('text');
    expect(sym.results.some((x) => x.kind === 'symbol' && x.file === 'src/math.ts' && x.symbol?.name === 'Calculator')).toBe(true);
    expect(sym.results.some((x) => x.file === 'src/app.ts')).toBe(true);
    expect(sym.tookMs).toBeGreaterThanOrEqual(0);

    const filtered = service.search(root, 'add', { mode: 'auto', file: 'src/app.ts', limit: 20 });
    expect(filtered.results.length).toBeGreaterThan(0);
    expect(filtered.results.every((x) => x.file === 'src/app.ts')).toBe(true);

    const text = service.search(root, 'legacy-token-xyz', { mode: 'text' });
    expect(text.mode).toBe('text');
    expect(text.results[0]?.file).toBe('src/legacy.js');
    expect(text.results[0]?.line).toBe(1);

    const re = service.search(root, 'run\\s*\\(', { mode: 'regex' });
    expect(re.mode).toBe('regex');
    expect(re.results.some((x) => x.file === 'src/app.ts' && x.line === 7)).toBe(true);

    const pathHit = service.search(root, 'legacy', { mode: 'auto' });
    expect(pathHit.results.some((x) => x.file === 'src/legacy.js')).toBe(true);

    expect(() => service.search(root, '   ')).toThrow(/query|查询/i);
    // 用法统计：不传 record 时按工具调用计入，UI 搜索传 record:false 不计。
    const beforeUsage = service.status(root).usage;
    const shown = service.search(root, 'Calculator', { record: undefined, limit: 3 });
    const st = service.status(root);
    expect(st.usage.searches).toBe(beforeUsage.searches + 1);
    expect(st.usage.toolCalls).toBe(beforeUsage.toolCalls + 1);
    expect(st.usage.savedChars).toBeGreaterThanOrEqual(beforeUsage.savedChars);
    expect(st.usage.savedTokensEstimate).toBe(Math.ceil(st.usage.savedChars / 4));
    const afterUi = service.search(root, 'Calculator', { record: false });
    expect(service.status(root).usage.searches).toBe(st.usage.searches);
    expect(afterUi.results).toEqual(shown.results);

    const rendered = require('../codeIndex').renderSearchResult(sym) as string;
    expect(rendered).toContain('src/math.ts');
    expect(rendered).toContain('Calculator');
    const emptyRendered = require('../codeIndex').renderSearchResult(service.search(root, 'no-such-token-123', { record: false })) as string;
    expect(emptyRendered.length).toBeGreaterThan(0);
  });

  test('引用查询覆盖定义、导入、调用、再导出与调用者统计', async () => {
    await service.rebuild(root, { workspaceId: 'ws-1' });
    const refs = service.references(root, 'add', { limit: 50, record: true });
    expect(refs.definitions.some((d) => d.name === 'add' && d.file === 'src/math.ts')).toBe(true);
    expect(refs.definitionTotal).toBeGreaterThanOrEqual(1);
    expect(refs.hits.some((h) => h.file === 'src/app.ts' && h.kind === 'call')).toBe(true);
    expect(refs.hits.some((h) => h.file === 'src/app.ts' && h.kind === 'import')).toBe(true);
    expect(refs.hits.some((h) => h.file === 'src/legacy.js' && h.kind === 'import')).toBe(true);
    expect(refs.callers).toBeGreaterThanOrEqual(1);
    expect(refs.importers).toBeGreaterThanOrEqual(2);
    expect(refs.baselineFiles).toBe(3);
    expect(refs.baselineBytes).toBeGreaterThan(0);
    expect(refs.savedChars).toBeGreaterThan(0);
    expect(refs.hits.every((h) => ['high', 'medium', 'low'].includes(h.confidence))).toBe(true);

    // file 用于限定「定义所在文件/目录片段」；不影响全局引用命中。
    const wrongFile = service.references(root, 'add', { file: 'src/app.ts', limit: 50, record: false });
    expect(wrongFile.fileFilter).toBe('src/app.ts');
    expect(wrongFile.definitions).toHaveLength(0);
    expect(wrongFile.hits).toHaveLength(0);
    const scoped = service.references(root, 'add', { file: 'src/math.ts', limit: 50, record: false });
    expect(scoped.definitions).toHaveLength(1);
    expect(scoped.definitions[0].file).toBe('src/math.ts');
    expect(scoped.hits.some((h) => h.file === 'src/app.ts')).toBe(true);

    const rendered = require('../codeIndex').renderReferences(refs) as string;
    expect(rendered).toContain('src/math.ts');
    expect(rendered).toContain('src/app.ts');
    expect(service.status(root).usage.references).toBe(1);
  });

  test('别名导入、默认导出重命名与 barrel 再导出链的调用点仍可追踪', async () => {
    write(
      root,
      'src/other.ts',
      [
        'export function uniqueCalc(n: number): number {',
        '  return n * 2;',
        '}',
        'export default function uniqueDefault(): number {',
        '  return 7;',
        '}',
        '',
      ].join('\n')
    );
    write(
      root,
      'src/consumer.ts',
      ["import { uniqueCalc as renamed } from './other';", 'import pick from \'./other\';', '', 'export const a = renamed(1);', 'export const b = pick();', ''].join('\n')
    );
    write(
      root,
      'src/barrel.ts',
      ["export { uniqueCalc as reexported } from './other';", "export * from './other';", ''].join('\n')
    );
    write(
      root,
      'src/through-barrel.ts',
      ["import { reexported as finalName } from './barrel';", 'export const c = finalName(2);', ''].join('\n')
    );
    write(
      root,
      'src/defaulted.ts',
      ['function standalone(): number {', '  return 3;', '}', 'export default standalone;', ''].join('\n')
    );
    write(
      root,
      'src/default-consumer.ts',
      ["import entry from './defaulted';", 'export const d = entry();', ''].join('\n')
    );
    await service.rebuild(root, { workspaceId: 'ws-1' });

    const refs = service.references(root, 'uniqueCalc', { limit: 50, record: false });
    expect(refs.definitions.some((d) => d.file === 'src/other.ts' && d.name === 'uniqueCalc')).toBe(true);
    expect(refs.hits).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: 'src/consumer.ts', line: 4, kind: 'call', confidence: 'high', label: '经导入别名' }),
      expect.objectContaining({ file: 'src/barrel.ts', line: 1, kind: 'reexport', confidence: 'high' }),
      expect.objectContaining({ file: 'src/through-barrel.ts', line: 1, kind: 'import', confidence: 'high', label: '经再导出导入' }),
      expect.objectContaining({ file: 'src/through-barrel.ts', line: 2, kind: 'call', confidence: 'high', label: '经再导出导入' }),
    ]));

    const defRefs = service.references(root, 'uniqueDefault', { limit: 50, record: false });
    expect(defRefs.hits).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: 'src/consumer.ts', line: 2, kind: 'import', confidence: 'high' }),
      expect.objectContaining({ file: 'src/consumer.ts', line: 5, kind: 'call', confidence: 'high', label: '经默认导出导入' }),
    ]));
    // 默认导出不应把消费者里的局部名误判为具名导入命中。
    expect(defRefs.hits.some((h) => h.file === 'src/consumer.ts' && h.line === 5 && h.label === '经导入')).toBe(false);

    const standaloneRefs = service.references(root, 'standalone', { limit: 50, record: false });
    expect(standaloneRefs.definitions.some((d) => d.file === 'src/defaulted.ts' && d.exported)).toBe(true);
    expect(standaloneRefs.hits).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: 'src/default-consumer.ts', line: 1, kind: 'import', confidence: 'high' }),
      expect.objectContaining({ file: 'src/default-consumer.ts', line: 2, kind: 'call', confidence: 'high', label: '经默认导出导入' }),
    ]));
  });

  test('codeContext 返回核心代码与邻接文件，缺失文件给出明确错误', async () => {
    await service.rebuild(root, { workspaceId: 'ws-1' });
    const ctx = service.codeContext(root, 'src/app.ts', { symbol: 'run', depth: 1, record: true });
    expect(ctx).toContain('src/app.ts');
    expect(ctx).toContain('function run');
    expect(ctx).toContain('`./math` → src/math.ts（add, Calculator）');
    // 邻接文件应带入依赖导出的符号信息。
    expect(ctx).toContain('src/math.ts');
    expect(ctx.length).toBeLessThanOrEqual(9000);
    expect(service.status(root).usage.contexts).toBeGreaterThanOrEqual(1);

    // 支持省略扩展名/部分路径。
    const loose = service.codeContext(root, 'app', { record: false });
    expect(loose).toContain('src/app.ts');
    expect(() => service.codeContext(root, 'src/nope.ts')).toThrow(/不在代码索引|相近路径/);
    expect(() => service.codeContext(root, '')).toThrow();
  });

  test('设置只保留 enabled 开关；关闭后状态仍保留索引与用量，重新启用恢复', async () => {
    await service.rebuild(root, { workspaceId: 'ws-1' });
    await service.updateSettings({ enabled: false });
    const st = service.status(root);
    expect(st.settings.enabled).toBe(false);
    expect(st.indexed).toBe(true);
    expect(st.files).toBe(3);

    await service.updateSettings({ enabled: true });
    expect(service.status(root).settings).toEqual({ enabled: true, indexDir: '' });
    expect(await service.updateSettings({ enabled: true })).toEqual({ enabled: true, indexDir: '' });
  });

  test('图谱按核心度输出节点与依赖边，可按文件聚焦并自动建立缺失索引', () => {
    const g = service.graph(root, { workspaceId: 'ws-1', workspaceName: '演示仓库', limit: 80 });
    expect(g.status.indexed).toBe(true);
    expect(g.totalFiles).toBe(3);
    expect(g.nodes.map((n) => n.path).sort()).toEqual(['src/app.ts', 'src/legacy.js', 'src/math.ts']);
    expect(g.totalEdges).toBeGreaterThanOrEqual(2);
    expect(g.edges.some((e) => e.from === 'src/app.ts' && e.to === 'src/math.ts')).toBe(true);
    expect(g.edges.some((e) => e.from === 'src/legacy.js' && e.to === 'src/math.ts')).toBe(true);
    expect(g.edges.every((e) => g.nodes.some((n) => n.path === e.from) && g.nodes.some((n) => n.path === e.to))).toBe(true);
    const appNode = g.nodes.find((n) => n.path === 'src/app.ts')!;
    expect(appNode.language).toBe('typescript');
    expect(appNode.lines).toBeGreaterThan(0);
    expect(appNode.symbols).toBeGreaterThanOrEqual(2);
    expect(appNode.topSymbols.some((s) => s.name === 'run')).toBe(true);
    expect(appNode.importedBy).toBeGreaterThanOrEqual(0);
    expect(appNode.imports).toBeGreaterThanOrEqual(1);
    expect(appNode.score).toBeGreaterThan(0);

    const focused = service.graph(root, { focus: 'src/app', depth: 1 });
    expect(focused.focus).toBe('src/app.ts');
    expect(focused.nodes.map((n) => n.path)).toContain('src/app.ts');
    expect(focused.nodes.map((n) => n.path)).toContain('src/math.ts');
    expect(focused.nodes.map((n) => n.path)).toEqual(['src/app.ts', 'src/math.ts']);
    expect(focused.truncated).toBe(true);
    expect(focused.status.workspaceId).toBe('');

    const unknownFocus = service.graph(root, { focus: 'src/not-there.ts', depth: 2 });
    expect(unknownFocus.focus).toBeNull();
    expect(unknownFocus.nodes.length).toBe(3);
  });

  test('设置可跨实例持久化且校验边界；索引库损坏时可重建恢复', async () => {
    const dataDir = path.join(tmp, 'data');
    await service.updateSettings({ enabled: false });
    service.close();
    service = new CodeIndexService(dataDir);
    expect(service.getSettings()).toEqual({ enabled: false, indexDir: '' });
    await service.updateSettings({ enabled: true });
    expect(service.getSettings()).toEqual({ enabled: true, indexDir: '' });

    await service.rebuild(root, { workspaceId: 'ws-1' });
    expect(service.status(root).indexed).toBe(true);
    service.close();
    const bad = path.join(dataDir, 'code-index');
    const files = fs.readdirSync(bad).filter((f) => f.endsWith('.sqlite') || f.endsWith('.db'));
    expect(files.length).toBeGreaterThan(0);
    // 把实际索引文件破坏后，rebuild 应删除并恢复。
    for (const f of files) {
      fs.writeFileSync(path.join(bad, f), 'not a sqlite database', 'latin1');
    }
    for (const extra of ['-wal', '-shm']) {
      try {
        fs.unlinkSync(path.join(bad, files[0] + extra));
      } catch {
        /* ignore */
      }
    }
    service = new CodeIndexService(dataDir);
    expect(service.status(root).indexed).toBe(false);
    const rebuilt = await service.rebuild(root, { workspaceId: 'ws-1' });
    expect(rebuilt.indexed).toBe(true);
    expect(rebuilt.files).toBeGreaterThanOrEqual(3);
  });

  test('自定义索引目录：重建生成的索引库落在自定义目录，状态与检索生效', async () => {
    const custom = path.join(tmp, 'custom-index');
    const settings = await service.updateSettings({ indexDir: custom });
    expect(settings).toEqual({ enabled: true, indexDir: custom });

    const st = await service.rebuild(root, { workspaceId: 'ws-1' });
    expect(st.indexed).toBe(true);
    expect(st.indexDirResolved).toBe(custom);
    expect(service.status(root).indexDirResolved).toBe(custom);
    const dbPattern = /^[0-9a-f]{40}\.db$/;
    expect(fs.readdirSync(custom).some((f) => dbPattern.test(f))).toBe(true);
    const defaultDir = path.join(tmp, 'data', 'code-index');
    expect(fs.readdirSync(defaultDir).filter((f) => dbPattern.test(f))).toEqual([]);
    expect(service.search(root, 'add', { record: false }).results.length).toBeGreaterThan(0);
  });

  test('自定义索引目录设置可跨实例持久化', async () => {
    const custom = path.join(tmp, 'persisted-index');
    await service.updateSettings({ indexDir: custom });
    await service.rebuild(root, { workspaceId: 'ws-1' });
    service.close();

    service = new CodeIndexService(path.join(tmp, 'data'));
    expect(service.getSettings()).toEqual({ enabled: true, indexDir: custom });
    const st = service.status(root);
    expect(st.indexDirResolved).toBe(custom);
    expect(st.indexed).toBe(true);
    expect(service.search(root, 'add', { record: false }).results.length).toBeGreaterThan(0);
  });

  test('切换索引目录迁移现有索引文件，恢复默认目录会迁移回来', async () => {
    await service.rebuild(root, { workspaceId: 'ws-1' });
    const defaultDir = path.join(tmp, 'data', 'code-index');
    const custom = path.join(tmp, 'moved-index');
    const dbName = fs.readdirSync(defaultDir).find((f) => /^[0-9a-f]{40}\.db$/.test(f));
    expect(dbName).toBeTruthy();

    expect(await service.updateSettings({ indexDir: custom })).toEqual({ enabled: true, indexDir: custom });
    expect(fs.existsSync(path.join(custom, dbName!))).toBe(true);
    expect(fs.existsSync(path.join(defaultDir, dbName!))).toBe(false);
    expect(service.status(root).indexed).toBe(true);
    expect(service.status(root).indexDirResolved).toBe(custom);
    expect(service.search(root, 'add', { record: false }).results.length).toBeGreaterThan(0);

    expect(await service.updateSettings({ indexDir: '' })).toEqual({ enabled: true, indexDir: '' });
    expect(fs.existsSync(path.join(defaultDir, dbName!))).toBe(true);
    expect(fs.existsSync(path.join(custom, dbName!))).toBe(false);
    expect(service.status(root).indexed).toBe(true);
    expect(service.status(root).indexDirResolved).toBe(defaultDir);
    expect(service.search(root, 'add', { record: false }).results.length).toBeGreaterThan(0);
  });

  test('非法索引目录（相对路径/指向文件）被拒绝且不改变设置与生效目录', async () => {
    await service.rebuild(root, { workspaceId: 'ws-1' });
    const beforeSettings = service.getSettings();
    const beforeDir = service.status(root).indexDirResolved;
    const filePath = path.join(tmp, 'not-a-dir.txt');
    fs.writeFileSync(filePath, 'x', 'utf8');

    // 用 Promise.resolve().then 包一层：updateSettings 同步抛错或返回 rejected Promise 都能被 rejects 断言捕获。
    await expect(Promise.resolve().then(() => service.updateSettings({ indexDir: 'relative/index-dir' }))).rejects.toThrow(/绝对路径/);
    await expect(Promise.resolve().then(() => service.updateSettings({ indexDir: filePath }))).rejects.toThrow(/不是目录/);
    expect(service.getSettings()).toEqual(beforeSettings);
    expect(service.status(root).indexDirResolved).toBe(beforeDir);
    expect(service.status(root).indexed).toBe(true);
  });
});

describe('CodeIndexService 后台索引任务契约', () => {
  let tmp: string;
  let root: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-cg-bg-'));
    root = path.join(tmp, 'repo');
    makeProject(root);
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

  test('后台重建期间 status 返回进行中、工具查询被保护、完成后回调且清空错误', async () => {
    const payloads: any[] = [];
    let resolveJob!: (status: any) => void;
    const runner = jest.fn(
      (payload: any) =>
        new Promise<any>((resolve) => {
          payloads.push(payload);
          resolveJob = resolve;
        })
    );
    const svc = new CodeIndexService(path.join(tmp, 'data'), { jobRunner: runner });
    const done = jest.fn();
    try {
      const snap = await svc.startBackgroundRebuild(root, { workspaceId: 'ws-bg', workspaceName: '后台仓库' }, done);
      expect(snap.indexed).toBe(false);
      expect(snap.syncing).toBe(true);
      expect(snap.jobMode).toBe('rebuild');
      expect(snap.jobStartedAt).toBeTruthy();
      expect(snap.jobError).toBeNull();
      expect(runner).toHaveBeenCalledTimes(1);
      expect(payloads[0]).toMatchObject({ root: root, mode: 'rebuild', dataDir: path.join(tmp, 'data') });

      const during = svc.status(root, { workspaceId: 'ws-bg', workspaceName: '后台仓库' });
      expect(during.syncing).toBe(true);
      expect(during.jobMode).toBe('rebuild');
      expect(during.jobStartedAt).toBe(snap.jobStartedAt);
      expect(() => svc.search(root, 'add')).toThrow(/后台重建/);
      expect(() => svc.references(root, 'add')).toThrow(/后台重建/);

      // 重复触发（含另一种模式）只返回同一任务状态，不重复启动。
      const again = await svc.startBackgroundSync(root, { workspaceId: 'ws-bg' }, { force: true, onDone: done });
      expect(runner).toHaveBeenCalledTimes(1);
      expect(again.syncing).toBe(true);
      expect(again.jobMode).toBe('rebuild');

      // 用独立实例在另一个连接生成真实完成态，模拟 worker 返回。
      const other = new CodeIndexService(path.join(tmp, 'data'));
      const final = await other.rebuild(root, { workspaceId: 'ws-bg', workspaceName: '后台仓库' });
      other.close();
      resolveJob({ ...final, syncing: false });
      await flush();

      expect(done).toHaveBeenCalledTimes(1);
      expect(done.mock.calls[0][0]).toMatchObject({ indexed: true, syncing: false, jobMode: null, jobError: null });
      const after = svc.status(root, { workspaceId: 'ws-bg', workspaceName: '后台仓库' });
      expect(after.indexed).toBe(true);
      expect(after.syncing).toBe(false);
      expect(after.jobStartedAt).toBeNull();
      expect(after.jobError).toBeNull();
      expect(svc.search(root, 'add').results.length).toBeGreaterThan(0);
    } finally {
      svc.close();
    }
  });

  test('后台任务失败记录 jobError、不触发完成回调，下一次启动清错并恢复可用', async () => {
    const pending: Array<{ resolve: (s: any) => void; reject: (e: any) => void }> = [];
    const runner = jest.fn(
      () =>
        new Promise<any>((resolve, reject) => {
          pending.push({ resolve, reject });
        })
    );
    const svc = new CodeIndexService(path.join(tmp, 'data'), { jobRunner: runner });
    const done = jest.fn();
    try {
      await svc.startBackgroundSync(root, { workspaceId: 'ws-bg' }, { force: true, onDone: done });
      expect(runner).toHaveBeenCalledTimes(1);
      pending[0].reject(new Error('模拟后台线程异常'));
      await flush();
      const failed = svc.status(root, { workspaceId: 'ws-bg' });
      expect(failed.syncing).toBe(false);
      expect(failed.jobError).toContain('模拟后台线程异常');
      expect(failed.indexed).toBe(false);
      expect(done).not.toHaveBeenCalled();
      expect(() => svc.search(root, 'add')).not.toThrow();

      const retry = await svc.startBackgroundRebuild(root, { workspaceId: 'ws-bg' }, done);
      expect(retry.syncing).toBe(true);
      expect(retry.jobError).toBeNull();
      expect(runner).toHaveBeenCalledTimes(2);
      const other = new CodeIndexService(path.join(tmp, 'data'));
      const final = await other.rebuild(root, { workspaceId: 'ws-bg' });
      other.close();
      pending[1].resolve({ ...final, syncing: false });
      await flush();
      expect(done).toHaveBeenCalledTimes(1);
      const recovered = svc.status(root, { workspaceId: 'ws-bg' });
      expect(recovered.indexed).toBe(true);
      expect(recovered.jobError).toBeNull();
      expect(recovered.syncing).toBe(false);
    } finally {
      svc.close();
    }
  });

  test('后台任务进行中关闭服务后，迟到的完成态不再回调', async () => {
    let resolveJob!: (status: any) => void;
    const runner = jest.fn(
      () =>
        new Promise<any>((resolve) => {
          resolveJob = resolve;
        })
    );
    const svc = new CodeIndexService(path.join(tmp, 'data'), { jobRunner: runner });
    const done = jest.fn();
    const other = new CodeIndexService(path.join(tmp, 'data'));
    const final = await other.rebuild(root, { workspaceId: 'ws-bg' });
    other.close();
    await svc.startBackgroundRebuild(root, { workspaceId: 'ws-bg' }, done);
    svc.close();
    resolveJob(final);
    await flush();
    expect(done).not.toHaveBeenCalled();
  });

  test('后台任务 payload 携带生效索引目录；切换目录会取消活动任务并切换成功', async () => {
    const payloads: any[] = [];
    const pending: Array<{ resolve: (s: any) => void; reject: (e: any) => void }> = [];
    const runner = jest.fn(
      (payload: any) =>
        new Promise<any>((resolve, reject) => {
          payloads.push(payload);
          pending.push({ resolve, reject });
        })
    );
    const svc = new CodeIndexService(path.join(tmp, 'data'), { jobRunner: runner });
    const done = jest.fn();
    try {
      const defaultDir = path.join(tmp, 'data', 'code-index');
      await svc.startBackgroundRebuild(root, { workspaceId: 'ws-bg' }, done);
      expect(payloads[0]).toMatchObject({ indexDir: defaultDir });

      const custom = path.join(tmp, 'bg-custom');
      const next = await svc.updateSettings({ indexDir: custom });
      expect(next.indexDir).toBe(custom);
      expect(svc.status(root).indexDirResolved).toBe(custom);

      // 被取消任务的迟到完成态不再触发回调，也不改写同步状态。
      pending[0].resolve({});
      await flush();
      expect(done).not.toHaveBeenCalled();
      expect(svc.status(root).syncing).toBe(false);

      const snap = await svc.startBackgroundSync(root, { workspaceId: 'ws-bg' }, { force: true, onDone: done });
      expect(snap.syncing).toBe(true);
      expect(payloads[1]).toMatchObject({ indexDir: custom });

      const other = new CodeIndexService(path.join(tmp, 'data'), { indexDir: custom });
      const final = await other.rebuild(root, { workspaceId: 'ws-bg' });
      other.close();
      pending[1].resolve({ ...final, syncing: false });
      await flush();
      expect(done).toHaveBeenCalledTimes(1);
      expect(svc.status(root).indexed).toBe(true);
      expect(svc.status(root).indexDirResolved).toBe(custom);
    } finally {
      svc.close();
    }
  });
});

describe('代码图谱工具声明、只读权限与运行时', () => {
  let tmp: string;
  let store: WebStore;
  let mcp: McpManager;
  let runner: WebRunner;
  let workspaceDir: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-cg-tool-'));
    workspaceDir = path.join(tmp, 'workspace');
    makeProject(workspaceDir);
    process.env.STARUP_DEFAULT_WORKSPACE_ROOT = workspaceDir;
    store = new WebStore(path.join(tmp, 'data'));
    mcp = new McpManager(store, () => undefined);
    runner = new WebRunner(store, mcp, () => undefined);
  });

  afterEach(async () => {
    try {
      await mcp.shutdown();
    } catch {
      /* ignore */
    }
    try {
      runner.codeIndexService.close();
    } catch {
      /* ignore */
    }
    try {
      store.close();
    } catch {
      /* ignore */
    }
    delete process.env.STARUP_DEFAULT_WORKSPACE_ROOT;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function row(): any {
    return {
      id: 'sess-cg',
      kind: 'chat',
      agentId: 'agent-cg',
      cwd: workspaceDir,
      workspacePath: workspaceDir,
      workspaceId: 'ws-cg',
    };
  }
  const agent: any = { id: 'agent-cg' };

  test('工具声明与只读子代理白名单一致，未注入运行时返回明确错误', async () => {
    const defs = builtinToolDefs();
    for (const name of ['code_search', 'code_references', 'code_context']) {
      expect(defs.some((d) => d.function.name === name)).toBe(true);
      expect(DELEGATE_READONLY_TOOL_NAMES.has(name)).toBe(true);
      expect(isBuiltinToolName(name)).toBe(true);
    }
    const noRuntime = await executeBuiltinTool('code_search', { query: 'add' }, { cwd: workspaceDir });
    expect(noRuntime.success).toBe(false);
    expect(noRuntime.error).toContain('代码图谱');
    const runtime = {
      search: jest.fn(() => ({ success: true, result: 'search-ok' })),
      references: jest.fn(() => ({ success: true, result: 'refs-ok' })),
      context: jest.fn(() => ({ success: true, result: 'ctx-ok' })),
    };
    expect((await executeBuiltinTool('code_search', { query: 'add' }, { cwd: workspaceDir, codeIndex: runtime })).result).toBe('search-ok');
    expect(runtime.search).toHaveBeenCalledWith({ query: 'add' });
    expect((await executeBuiltinTool('code_references', { symbol: 'add' }, { cwd: workspaceDir, codeIndex: runtime })).result).toBe('refs-ok');
    expect((await executeBuiltinTool('code_context', { file: 'src/app.ts' }, { cwd: workspaceDir, codeIndex: runtime })).result).toBe('ctx-ok');
  });

  test('只读子代理可自动调用三工具，写入/执行/嵌套委派始终硬拒绝', () => {
    for (const [name, args] of [
      ['code_search', { query: 'add' }],
      ['code_references', { symbol: 'add', file: 'src/app.ts' }],
      ['code_context', { file: 'src/app.ts', symbol: 'run' }],
    ] as const) {
      const verdict = assessToolCall(name, args, 'delegate', DEFAULT_AUTONOMY_POLICY);
      expect(verdict.effect).toBe('auto');
      expect(verdict.category).toBe('read');
      expect(verdict.risk).toBe('low');
    }
    const permissive: any = { read: 'auto', write: 'auto', exec: 'auto', network: 'auto', publish: 'auto', secrets: 'auto', delete: 'auto' };
    for (const name of ['write', 'edit', 'bash', 'delegate_task', 'write_file', 'edit_file', 'exec_command']) {
      const verdict = assessToolCall(name, { path: 'src/app.ts' }, 'delegate', permissive);
      expect(verdict.effect).toBe('deny');
      expect(verdict.category).toBe('exec');
    }
  });

  test('真实工具集：禁用时不暴露代码工具；查询可用并计入所属工作区用量', async () => {
    const ts = await (runner as any).buildToolset(row(), agent, null, '', true);
    const names = ts.defs.map((d: any) => d.function.name);
    for (const n of ['code_search', 'code_references', 'code_context', 'read', 'glob', 'grep']) {
      expect(names).toContain(n);
    }
    // 只读子代理不暴露写入/执行工具；旧名也不再暴露（list_dir 仅保留为过渡兼容名）
    for (const n of ['write', 'edit', 'bash', 'write_file', 'edit_file', 'exec_command', 'read_file', 'grep_search', 'list_dir', 'pwsh', 'delegate_task']) {
      expect(names).not.toContain(n);
    }
    expect(ts.readonly).toBe(true);
    expect(ts.codeIndex).toBeTruthy();

    const search = await ts.codeIndex.search({ query: 'add', limit: 5 });
    expect(search.success).toBe(true);
    expect(search.result).toContain('src/math.ts');
    const refs = await ts.codeIndex.references({ symbol: 'add', limit: 20 });
    expect(refs.success).toBe(true);
    expect(refs.result).toContain('src/app.ts');
    const ctx = await ts.codeIndex.context({ file: 'src/app.ts', symbol: 'run' });
    expect(ctx.success).toBe(true);
    expect(ctx.result).toContain('function run');
    expect((await ts.codeIndex.search({ query: '  ' })).success).toBe(false);
    expect((await ts.codeIndex.references({})).success).toBe(false);
    expect((await ts.codeIndex.context({})).success).toBe(false);
    const impact = await ts.codeIndex.impact({ file: 'src/app.ts' });
    expect(impact.success).toBe(true);

    const status = runner.codeIndexService.status(workspaceDir, { workspaceId: 'ws-cg' });
    expect(status.indexed).toBe(true);
    // 普通对话/只读子代理里的 Agent 工具调用也要计入所属工作区用量，统计才真实。
    expect(status.usage.searches).toBe(1);
    expect(status.usage.references).toBe(1);
    expect(status.usage.contexts).toBe(1);
    expect(status.usage.impacts).toBe(1);
    expect(status.usage.toolCalls).toBe(4);
    expect(status.usage.savedChars).toBeGreaterThanOrEqual(0);

    await runner.codeIndexService.updateSettings({ enabled: false });
    const off = await (runner as any).buildToolset(row(), agent, null, '', true);
    const offNames = off.defs.map((d: any) => d.function.name);
    expect(offNames).not.toContain('code_search');
    expect(offNames).not.toContain('code_references');
    expect(offNames).not.toContain('code_context');
    expect(offNames).not.toContain('code_impact');
    const blocked = await off.codeIndex.search({ query: 'add' });
    expect(blocked.success).toBe(false);
    expect(blocked.error).toContain('已关闭');
    const blockedImpact = await off.codeIndex.impact({ file: 'src/app.ts' });
    expect(blockedImpact.success).toBe(false);
    expect(blockedImpact.error).toContain('已关闭');
    await runner.codeIndexService.updateSettings({ enabled: true });

    // 只读咨询保留完整代码检索，不附带写入和编排入口；普通 chat 会话默认可带受控 bash（逐条审批）。
    const consult = await (runner as any).buildToolset(row(), agent, undefined, '', false);
    const consultNames = consult.defs.map((d: any) => d.function.name);
    const readTools = ['code_search', 'code_references', 'code_context', 'code_impact', 'read', 'glob', 'grep'];
    const writeTools = ['write', 'edit', 'dispatch_worker'];
    expect(consultNames).toEqual(expect.arrayContaining(readTools));
    expect(consultNames).not.toEqual(expect.arrayContaining(writeTools));
    expect(consultNames).toContain('bash');
    expect(consult.consultExec).toBe(true);
  });

  test('隔离 worktree 会话的代码工具调用计入所属工作区统计，并从工作区索引播种', async () => {
    await runner.codeIndexService.rebuild(workspaceDir, { workspaceId: 'ws-cg' });
    const wsBuiltAt = runner.codeIndexService.status(workspaceDir).builtAt;
    const wtDir = path.join(tmp, 'worktree');
    fs.cpSync(workspaceDir, wtDir, { recursive: true });
    const wtRow = { ...row(), cwd: wtDir };
    const ts = await (runner as any).buildToolset(wtRow, agent, null, '', false);
    const res = await ts.codeIndex.search({ query: 'add', limit: 5 });
    expect(res.success).toBe(true);

    const wsStatus = runner.codeIndexService.status(workspaceDir);
    expect(wsStatus.usage.searches).toBe(1);
    expect(wsStatus.usage.toolCalls).toBe(1);
    const wtStatus = runner.codeIndexService.status(wtDir);
    expect(wtStatus.indexed).toBe(true);
    expect(wtStatus.usage.toolCalls).toBe(0);
    expect(wtStatus.builtAt).toBe(wsBuiltAt);
  });
});

describe('代码图谱 HTTP API', () => {
  let tmp: string;
  let workspaceDir: string;
  let store: WebStore;
  let mcp: McpManager;
  let runner: WebRunner;
  let server: http.Server;
  let base: string;
  let workspaceId: string;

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
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-cg-api-'));
    workspaceDir = path.join(tmp, 'workspace');
    makeProject(workspaceDir);
    process.env.STARUP_DEFAULT_WORKSPACE_ROOT = workspaceDir;
    store = new WebStore(path.join(tmp, 'data'));
    mcp = new McpManager(store, () => undefined);
    runner = new WebRunner(store, mcp, () => undefined);
    const ctx = createWebApp(store, mcp, runner, { apiOnly: true });
    server = http.createServer(ctx.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as any).port}/api`;
    const defaults = await api('GET', '/workspaces');
    expect(defaults.status).toBe(200);
    const ws = defaults.data.workspaces.find((w: any) => w.isDefault) || defaults.data.workspaces[0];
    expect(ws).toBeTruthy();
    workspaceId = ws.id;
  });

  afterAll(async () => {
    try {
      await mcp.shutdown();
    } catch {
      /* ignore */
    }
    try {
      runner.codeIndexService.close();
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
    delete process.env.STARUP_DEFAULT_WORKSPACE_ROOT;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('状态、重建、图谱、搜索、同步、配置的契约与错误响应', async () => {
    const initial = await api('GET', `/code-index?workspaceId=${encodeURIComponent(workspaceId)}`);
    expect(initial.status).toBe(200);
    expect(initial.data.indexed).toBe(false);
    expect(initial.data.workspaceId).toBe(workspaceId);
    expect(initial.data.workspaceName).toBeTruthy();
    expect(initial.data.settings).toEqual({ enabled: true, indexDir: '' });
    expect((await api('GET', '/code-index?workspaceId=no-such-ws')).status).toBe(404);

    const rebuilt = await api('POST', '/code-index/rebuild', { workspaceId });
    expect(rebuilt.status).toBe(200);
    expect(rebuilt.data.indexed).toBe(true);
    expect(rebuilt.data.files).toBe(3);
    expect(rebuilt.data.workspaceId).toBe(workspaceId);
    expect(rebuilt.data.syncing).toBe(false);
    expect(rebuilt.data.usage.toolCalls).toBe(0);

    const graph = await api(
      'GET',
      `/code-index/graph?workspaceId=${encodeURIComponent(workspaceId)}&limit=50&focus=${encodeURIComponent('src/app.ts')}&depth=1`
    );
    expect(graph.status).toBe(200);
    expect(graph.data.focus).toBe('src/app.ts');
    expect(graph.data.nodes.length).toBeGreaterThanOrEqual(2);
    expect(graph.data.nodes.map((n: any) => n.path)).toContain('src/math.ts');
    expect(graph.data.edges.some((e: any) => e.from === 'src/app.ts' && e.to === 'src/math.ts')).toBe(true);
    expect(graph.data.status.indexed).toBe(true);
    expect(graph.data.status.workspaceId).toBe(workspaceId);

    const sym = await api('GET', `/code-index/search?workspaceId=${encodeURIComponent(workspaceId)}&q=${encodeURIComponent('add')}&mode=auto&limit=8`);
    expect(sym.status).toBe(200);
    expect(sym.data.mode).toBe('text');
    expect(sym.data.results.some((x: any) => x.file === 'src/math.ts' && x.symbol?.name === 'add')).toBe(true);
    expect(sym.data.tookMs).toBeGreaterThanOrEqual(0);

    const re = await api('GET', `/code-index/search?workspaceId=${encodeURIComponent(workspaceId)}&q=${encodeURIComponent('run\\s*\\(')}&mode=regex&file=${encodeURIComponent('src/app.ts')}`);
    expect(re.status).toBe(200);
    expect(re.data.mode).toBe('regex');
    expect(re.data.results.every((x: any) => x.file === 'src/app.ts')).toBe(true);
    expect(re.data.results.length).toBeGreaterThan(0);

    // UI 搜索不记入工具节省统计。
    const afterSearch = await api('GET', `/code-index?workspaceId=${encodeURIComponent(workspaceId)}`);
    expect(afterSearch.data.usage.searches).toBe(0);
    expect(afterSearch.data.usage.toolCalls).toBe(0);

    expect((await api('GET', `/code-index/search?workspaceId=${encodeURIComponent(workspaceId)}&q=`)).status).toBe(400);
    expect((await api('GET', `/code-index/search?workspaceId=${encodeURIComponent(workspaceId)}&q=add&mode=bogus`)).status).toBe(400);

    const config = await api('POST', '/code-index/config', { workspaceId, enabled: false });
    expect(config.status).toBe(200);
    expect(config.data.settings).toEqual({ enabled: false, indexDir: '' });
    expect(config.data.workspaceId).toBe(workspaceId);
    expect((await api('POST', '/code-index/config', { workspaceId, enabled: 'yes' })).status).toBe(400);
    // 旧客户端可能仍带已移除的仓库地图字段：忽略而不报错，也不会写回设置。
    const legacyConfig = await api('POST', '/code-index/config', { workspaceId, enabled: true, autoInject: false, maxMapTokens: 900 });
    expect(legacyConfig.status).toBe(200);
    expect(legacyConfig.data.settings).toEqual({ enabled: true, indexDir: '' });
    const saved = await api('GET', `/code-index?workspaceId=${encodeURIComponent(workspaceId)}`);
    expect(saved.data.settings).toEqual({ enabled: true, indexDir: '' });

    write(workspaceDir, 'src/api-added.ts', 'export function fromApi(): number { return 42; }\n');
    const synced = await api('POST', '/code-index/sync', { workspaceId });
    expect(synced.status).toBe(200);
    expect(synced.data.files).toBe(4);
    expect(synced.data.workspaceId).toBe(workspaceId);
    const found = await api('GET', `/code-index/search?workspaceId=${encodeURIComponent(workspaceId)}&q=fromApi&mode=symbol`);
    expect(found.data.results[0]?.file).toBe('src/api-added.ts');

    // 不存在的绝对路径作为 workspaceId 应返回 404；不存在的子路由仍为 API 404。
    expect((await api('GET', `/code-index?workspaceId=${encodeURIComponent(path.join(tmp, 'missing'))}`)).status).toBe(404);
    expect((await api('GET', '/code-index/not-a-route')).status).toBe(404);

    // 绝对目录可用（尚未注册的现存目录也允许被索引查看，id 即目录本身）。
    const standalone = path.join(tmp, 'standalone');
    write(standalone, 'lib.ts', 'export const standaloneSymbol = 7;\n');
    const absStatus = await api('GET', `/code-index?workspaceId=${encodeURIComponent(standalone)}`);
    expect(absStatus.status).toBe(200);
    expect(absStatus.data.workspaceId).toBe(standalone);
    const absRebuild = await api('POST', '/code-index/rebuild', { workspaceId: standalone });
    expect(absRebuild.data.files).toBe(1);
  });

  test('索引目录设置 API 契约：自定义目录、非法值与恢复默认', async () => {
    const custom = path.join(tmp, 'api-custom-index');
    const setCustom = await api('POST', '/code-index/config', { workspaceId, indexDir: custom });
    expect(setCustom.status).toBe(200);
    expect(setCustom.data.settings).toEqual({ enabled: true, indexDir: custom });
    expect(setCustom.data.indexDirResolved).toBe(custom);

    const badType = await api('POST', '/code-index/config', { workspaceId, indexDir: 123 });
    expect(badType.status).toBe(400);
    const relative = await api('POST', '/code-index/config', { workspaceId, indexDir: 'relative-dir' });
    expect(relative.status).toBe(400);
    expect(String(relative.data?.error || relative.data?.message || '')).toContain('绝对路径');
    const afterBad = await api('GET', `/code-index?workspaceId=${encodeURIComponent(workspaceId)}`);
    expect(afterBad.data.settings.indexDir).toBe(custom);
    expect(afterBad.data.indexDirResolved).toBe(custom);

    const reset = await api('POST', '/code-index/config', { workspaceId, indexDir: '' });
    expect(reset.status).toBe(200);
    expect(reset.data.settings.indexDir).toBe('');
    expect(reset.data.indexDirResolved).toBe(path.join(tmp, 'data', 'code-index'));
  });
});
