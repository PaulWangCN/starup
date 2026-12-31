/**
 * 代码查询异步客户端（CodeIndexQueryClient）：
 * - 未编译环境（ts-jest 无 worker 产物）回退同步直调，仍返回 Promise，结果与 CodeIndexService 一致；
 * - 并发查询串行排队，各自拿到对应结果，单个失败不串扰后续查询；
 * - 主线程后台重建/同步进行中时，客户端按同步 API 的同一文案拒绝；
 * - WebRunner 暴露 codeIndexQuery，shutdown() 安全关闭且幂等。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeIndexQueryClient, CodeIndexService } from '../codeIndex';
import { WebStore } from '../store';
import { McpManager } from '../mcp';
import { WebRunner } from '../runner';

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
  write(root, 'README.md', '# 演示项目\n');
}

/** 去掉随耗时变化的 tookMs，便于比较同步与异步结果主体是否一致。 */
function withoutTiming<T extends object>(value: T): any {
  const copy: any = { ...(value as any) };
  delete copy.tookMs;
  return copy;
}

describe('CodeIndexQueryClient 回退同步直调（ts-jest 无 worker 产物）', () => {
  let tmp: string;
  let root: string;
  let service: CodeIndexService;
  let client: CodeIndexQueryClient;

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-cg-qc-'));
    root = path.join(tmp, 'repo');
    makeProject(root);
    service = new CodeIndexService(path.join(tmp, 'data'));
    await service.rebuild(root, { workspaceId: 'ws-qc' });
    client = new CodeIndexQueryClient({ service });
  });

  afterEach(() => {
    try {
      client.close();
    } catch {
      /* ignore */
    }
    try {
      service.close();
    } catch {
      /* ignore */
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('五种查询都返回 Promise，且结果与同步 CodeIndexService 一致', async () => {
    const pSearch = client.search(root, 'add', { limit: 5, record: false, workspaceId: 'ws-qc' });
    expect(pSearch).toBeInstanceOf(Promise);
    const search = await pSearch;
    expect(search.results.length).toBeGreaterThan(0);
    expect(withoutTiming(search)).toEqual(withoutTiming(service.search(root, 'add', { limit: 5, record: false, workspaceId: 'ws-qc' })));

    const pRefs = client.references(root, 'add', { limit: 20, record: false, workspaceId: 'ws-qc' });
    expect(pRefs).toBeInstanceOf(Promise);
    const refs = await pRefs;
    expect(refs.definitions.length).toBeGreaterThan(0);
    expect(withoutTiming(refs)).toEqual(withoutTiming(service.references(root, 'add', { limit: 20, record: false, workspaceId: 'ws-qc' })));

    const pCtx = client.codeContext(root, 'src/app.ts', { symbol: 'run', record: false });
    expect(pCtx).toBeInstanceOf(Promise);
    const ctx = await pCtx;
    expect(ctx).toContain('function run');
    expect(ctx).toBe(service.codeContext(root, 'src/app.ts', { symbol: 'run', record: false }));

    const pImpact = client.impact(root, { file: 'src/app.ts', record: false });
    expect(pImpact).toBeInstanceOf(Promise);
    const impact = await pImpact;
    expect(withoutTiming(impact)).toEqual(withoutTiming(service.impact(root, { file: 'src/app.ts', record: false })));

    const pGraph = client.graph(root, { limit: 10, workspaceId: 'ws-qc' });
    expect(pGraph).toBeInstanceOf(Promise);
    const graph = await pGraph;
    const syncGraph = service.graph(root, { limit: 10, workspaceId: 'ws-qc' });
    expect(graph.nodes).toEqual(syncGraph.nodes);
    expect(graph.edges).toEqual(syncGraph.edges);
    expect(graph.totalFiles).toBe(syncGraph.totalFiles);
    expect(graph.totalEdges).toBe(syncGraph.totalEdges);
    expect(graph.focus).toBe(syncGraph.focus);
    expect(graph.truncated).toBe(syncGraph.truncated);
    expect(graph.status.indexed).toBe(true);
  });

  test('并发查询串行排队：各自 resolve 到对应结果，单个失败不串扰后续查询', async () => {
    const [addRes, mulRes, ctx, refs, graph] = await Promise.all([
      client.search(root, 'add', { limit: 5, record: false }),
      client.search(root, 'multiply', { limit: 5, record: false }),
      client.codeContext(root, 'src/app.ts', { symbol: 'run', record: false }),
      client.references(root, 'Calculator', { limit: 10, record: false }),
      client.graph(root, { limit: 5 }),
    ]);
    expect(addRes.query).toBe('add');
    expect(addRes.results.length).toBeGreaterThan(0);
    expect(addRes.results.some((r) => r.symbol?.name === 'add' || r.text.includes('add'))).toBe(true);
    expect(mulRes.query).toBe('multiply');
    expect(mulRes.results.length).toBeGreaterThan(0);
    expect(mulRes.results.some((r) => r.symbol?.name === 'multiply' || r.text.includes('multiply'))).toBe(true);
    expect(mulRes.results.some((r) => r.symbol?.name === 'multiply')).toBe(true);
    expect(addRes.results.some((r) => r.symbol?.name === 'multiply')).toBe(false);
    expect(ctx).toContain('function run');
    expect(refs.symbol).toBe('Calculator');
    expect(refs.definitions.some((d) => d.name === 'Calculator')).toBe(true);
    expect(graph.status.indexed).toBe(true);
    expect(graph.nodes.length).toBeGreaterThan(0);

    // 排在前面的查询失败（空 query）时，后续查询仍应按顺序正常 resolve。
    const bad = client.search(root, '   ');
    const good = client.search(root, 'multiply', { limit: 3, record: false });
    await expect(bad).rejects.toThrow(/query 不能为空/);
    const goodRes = await good;
    expect(goodRes.query).toBe('multiply');
    expect(goodRes.results.length).toBeGreaterThan(0);
  });

  test('close() 幂等，其后仍可继续使用客户端（懒启动/回退）', async () => {
    expect(() => client.close()).not.toThrow();
    expect(() => client.close()).not.toThrow();
    const res = await client.search(root, 'add', { limit: 3, record: false });
    expect(res.query).toBe('add');
    expect(res.results.length).toBeGreaterThan(0);
  });
});

describe('CodeIndexQueryClient 后台任务互斥', () => {
  let tmp: string;
  let root: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-cg-qc-bg-'));
    root = path.join(tmp, 'repo');
    makeProject(root);
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('后台重建/同步进行中时，客户端以与同步 API 一致的文案拒绝', async () => {
    const never = () => new Promise<any>(() => undefined);
    const service = new CodeIndexService(path.join(tmp, 'data'), { jobRunner: never });
    const client = new CodeIndexQueryClient({ service });
    const service2 = new CodeIndexService(path.join(tmp, 'data2'), { jobRunner: never });
    const client2 = new CodeIndexQueryClient({ service: service2 });
    try {
      const snap = await service.startBackgroundRebuild(root, { workspaceId: 'ws-bg' });
      expect(snap.syncing).toBe(true);
      expect(snap.jobMode).toBe('rebuild');
      const expected = service.activeJobMessageFor(root);
      expect(expected).toContain('后台重建');
      let syncMessage = '';
      try {
        service.search(root, 'add');
      } catch (e: any) {
        syncMessage = e.message;
      }
      expect(syncMessage).toBe(expected);

      await expect(client.search(root, 'add')).rejects.toThrow(expected!);
      await expect(client.references(root, 'add')).rejects.toThrow(expected!);
      await expect(client.codeContext(root, 'src/app.ts')).rejects.toThrow(expected!);
      await expect(client.impact(root, { file: 'src/app.ts' })).rejects.toThrow(expected!);
      await expect(client.graph(root)).rejects.toThrow(expected!);
      expect(service.activeJobMessageFor(root)).toBe(expected);

      // 同步任务走同一条互斥通道，文案区分模式。
      const snap2 = await service2.startBackgroundSync(root, { workspaceId: 'ws-bg' }, { force: true });
      expect(snap2.syncing).toBe(true);
      expect(snap2.jobMode).toBe('sync');
      expect(service2.activeJobMessageFor(root)).toContain('后台同步');
      await expect(client2.search(root, 'add')).rejects.toThrow(/后台同步/);
    } finally {
      client.close();
      client2.close();
      service.close();
      service2.close();
    }
  });
});

describe('WebRunner 集成 codeIndexQuery', () => {
  let tmp: string;
  let store: WebStore;
  let mcp: McpManager;
  let runner: WebRunner;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-cg-qc-runner-'));
    process.env.STARUP_DEFAULT_WORKSPACE_ROOT = path.join(tmp, 'workspace');
    store = new WebStore(path.join(tmp, 'data'));
    mcp = new McpManager(store, () => undefined);
    runner = new WebRunner(store, mcp, () => undefined);
  });

  afterEach(async () => {
    try {
      await runner.shutdown();
    } catch {
      /* ignore */
    }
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

  test('暴露 codeIndexQuery 客户端；shutdown() 安全关闭且幂等', async () => {
    expect(runner.codeIndexQuery).toBeInstanceOf(CodeIndexQueryClient);
    expect(typeof runner.codeIndexQuery.search).toBe('function');
    expect(typeof runner.codeIndexQuery.references).toBe('function');
    expect(typeof runner.codeIndexQuery.codeContext).toBe('function');
    expect(typeof runner.codeIndexQuery.impact).toBe('function');
    expect(typeof runner.codeIndexQuery.graph).toBe('function');
    await expect(runner.shutdown()).resolves.toBeUndefined();
    await expect(runner.shutdown()).resolves.toBeUndefined();
  });
});
