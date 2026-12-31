/**
 * F1 回归：冷建索引分批提交（断点续建）与索引/查询两阶段超时。
 * - doSync 分批：大 fixture 冷建产生多个批次、revision 递增、graphStats 一致；
 * - 断点续建：模拟「已提交批次 + 尾部元数据未写」的中断现场，再次同步只重做剩余变更；
 * - 真实 worker 路径（生产协议）：临时 .cjs 入口经 ts-node 加载 codeIndexQueryWorker.ts，
 *   覆盖 stage:'query' 阶段消息、五种查询结果与同步一致、索引/查询两阶段超时与线程重启。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from '../../core/persistence/sqlite';
import { CodeIndexQueryClient, CodeIndexService } from '../codeIndex';

jest.setTimeout(120000);

function write(root: string, rel: string, text: string): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

/**
 * 生成可搜索、含符号/导入关系的模块文件；pad=true 时追加填充行以拉长正则全量扫描耗时。
 * 额外的「回溯重行」只在每 40 个文件里放一行：正则 `(a+)+z` 在这类长 a 串上失败匹配会指数级回溯
 * （单行约 1s 量级），使查询耗时与数十 ms 的超时阈值拉开数量级以上，消除「查询先于定时器完成」的竞态。
 */
function writeModule(root: string, index: number, pad = false): void {
  const n = index;
  const lines = [
    `// module ${n}`,
    `export interface Shape${n} { id: number; label: string }`,
    `export function compute${n}(a: number, b: number): number {`,
    `  return a + b + ${n};`,
    `}`,
    `export class Helper${n} {`,
    `  run(value: number): number { return compute${n}(value, ${n}); }`,
    `}`,
  ];
  if (pad) {
    for (let i = 0; i < 80; i++) lines.push(`// filler ${n}-${i} lorem ipsum dolor sit amet consectetur`);
    if (n % 40 === 0) lines.push(`// ${'a'.repeat(26)}c`);
  }
  write(root, `src/mod${String(n).padStart(4, '0')}.ts`, lines.join('\n') + '\n');
}

function writeModules(root: string, from: number, to: number, pad = false): void {
  for (let i = from; i < to; i++) writeModule(root, i, pad);
}

/** 去掉随耗时变化的 tookMs，便于比较同步与异步结果主体是否一致。 */
function withoutTiming<T extends object>(value: T): any {
  const copy: any = { ...(value as any) };
  delete copy.tookMs;
  return copy;
}

function openIndexDb(dataDir: string): Database {
  const dir = path.join(dataDir, 'code-index');
  const file = fs.readdirSync(dir).find((f) => f.endsWith('.db'));
  if (!file) throw new Error(`未找到索引库：${dir}`);
  return new Database(path.join(dir, file));
}

function readMetaMap(dataDir: string): Map<string, string> {
  const db = openIndexDb(dataDir);
  try {
    const rows = db.prepare('SELECT key, value FROM meta').all() as Array<{ key: string; value: string }>;
    return new Map(rows.map((r) => [r.key, r.value]));
  } finally {
    db.close();
  }
}

/** 直接改写索引库 meta（模拟中断现场或清理缓存统计），调用方负责先关闭 CodeIndexService。 */
function withIndexDb(dataDir: string, fn: (db: Database) => void): void {
  const db = openIndexDb(dataDir);
  try {
    fn(db);
  } finally {
    db.close();
  }
}

/** 写一个临时 .cjs 入口：经 ts-node 加载仓库内的 TS worker 脚本，覆盖真实 worker 协议路径。 */
function writeWorkerEntry(dir: string): string {
  const entry = path.join(dir, 'query-worker-entry.cjs');
  const tsNodePath = require.resolve('ts-node');
  const project = path.resolve(__dirname, '..', '..', '..', 'tsconfig.json');
  const workerTsPath = path.resolve(__dirname, '..', 'codeIndexQueryWorker.ts');
  const source = [
    "'use strict';",
    `require(${JSON.stringify(tsNodePath)}).register({`,
    '  transpileOnly: true,',
    `  project: ${JSON.stringify(project)},`,
    "  compilerOptions: { module: 'commonjs', target: 'ES2022', esModuleInterop: true, skipLibCheck: true, resolveJsonModule: true },",
    '});',
    `require(${JSON.stringify(workerTsPath)});`,
    '',
  ].join('\n');
  fs.writeFileSync(entry, source, 'utf8');
  return entry;
}

describe('doSync 分批提交（断点续建）', () => {
  let tmp: string;
  let root: string;
  let dataDir: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-cg-batch-'));
    root = path.join(tmp, 'repo');
    dataDir = path.join(tmp, 'data');
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  test('120 文件冷建分多批提交：revision 递增、graphStats 一致，重复同步不变', async () => {
    writeModules(root, 0, 120);
    const service = new CodeIndexService(dataDir);
    try {
      const status = await service.sync(root, { workspaceId: 'ws-batch' });
      expect(status.indexed).toBe(true);
      expect(status.files).toBe(120);
      // 每批最多 48 个文件：120 个文件至少 3 个批次事务。
      expect(status.revision).toBeGreaterThanOrEqual(3);

      const meta = readMetaMap(dataDir);
      expect(meta.get('builtAt')).toBeTruthy();
      expect(meta.get('files')).toBe('120');
      expect(meta.get('lastSyncChanged')).toBe('120');
      expect(Number(meta.get('revision'))).toBe(status.revision);

      expect(service.search(root, 'compute57', { mode: 'symbol', limit: 5, record: false }).results.some((r) => r.symbol?.name === 'compute57')).toBe(true);
      const graph = service.graph(root, { limit: 200, workspaceId: 'ws-batch' });
      expect(graph.totalFiles).toBe(120);
      expect(graph.nodes.length).toBeGreaterThan(0);

      // 无变化再次同步：不产生新批次，graphStats 与状态保持一致。
      const again = await service.sync(root, { workspaceId: 'ws-batch' });
      expect(again.files).toBe(120);
      expect(again.revision).toBe(status.revision);
      expect(again.symbols).toBe(status.symbols);
      expect(again.edges).toBe(status.edges);
      expect(again.references).toBe(status.references);
      const statusAgain = service.status(root, { workspaceId: 'ws-batch' });
      expect(statusAgain.revision).toBe(status.revision);
      expect(statusAgain.symbols).toBe(status.symbols);
      expect(statusAgain.edges).toBe(status.edges);
    } finally {
      service.close();
    }
  });

  test('断点续建：已提交批次保留，再次同步只重做剩余变更且结果完整', async () => {
    // 阶段 1：先提交前 60 个文件的批次，然后模拟进程在写尾部元数据前被终止。
    writeModules(root, 0, 60);
    const first = new CodeIndexService(dataDir);
    try {
      await first.sync(root, { workspaceId: 'ws-resume' });
    } finally {
      first.close();
    }
    let committedRevision = 0;
    withIndexDb(dataDir, (db) => {
      const rows = db.prepare('SELECT key, value FROM meta').all() as Array<{ key: string; value: string }>;
      committedRevision = Number(rows.find((r) => r.key === 'revision')?.value || '0');
      expect(committedRevision).toBeGreaterThanOrEqual(2); // 60 个文件已分 ≥2 批提交
      db.exec(
        "DELETE FROM meta WHERE key IN ('builtAt', 'updatedAt', 'files', 'skipped', 'truncated', 'lastSyncAt', 'lastSyncMs', 'lastDurationMs', 'lastSyncChanged', 'lastParseFailures', 'graphStats')",
      );
    });
    expect(readMetaMap(dataDir).has('builtAt')).toBe(false);

    // 阶段 2：补齐其余 60 个文件后重开服务（等价新进程恢复），只应重做新增的 60 个文件。
    writeModules(root, 60, 120);
    const resumed = new CodeIndexService(dataDir);
    try {
      const status = await resumed.sync(root, { workspaceId: 'ws-resume' });
      expect(status.indexed).toBe(true);
      expect(status.files).toBe(120);
      const meta = readMetaMap(dataDir);
      expect(meta.get('builtAt')).toBeTruthy();
      expect(meta.get('files')).toBe('120');
      expect(meta.get('lastSyncChanged')).toBe('60');
      expect(Number(meta.get('revision'))).toBeGreaterThanOrEqual(committedRevision + 2);

      // 前后两半都已入库：符号与词项搜索均可用。
      expect(resumed.search(root, 'compute3', { mode: 'symbol', limit: 5, record: false }).results.some((r) => r.symbol?.name === 'compute3')).toBe(true);
      expect(resumed.search(root, 'compute110', { mode: 'symbol', limit: 5, record: false }).results.some((r) => r.symbol?.name === 'compute110')).toBe(true);
      const graph = resumed.graph(root, { limit: 200, workspaceId: 'ws-resume' });
      expect(graph.totalFiles).toBe(120);
      expect(graph.nodes.length).toBeGreaterThan(0);
    } finally {
      resumed.close();
    }
  });
});

describe("CodeIndexQueryClient 真实 worker 路径（stage:'query' 协议）", () => {
  let tmp: string;
  let root: string;
  let dataDir: string;
  let workerFile: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starup-cg-worker-'));
    root = path.join(tmp, 'repo');
    dataDir = path.join(tmp, 'data');
    workerFile = writeWorkerEntry(tmp);
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  test('冷建经索引阶段完成，五种查询结果与同步一致，热搜索经 stage 切换正常', async () => {
    writeModules(root, 0, 24);
    const service = new CodeIndexService(dataDir);
    const client = new CodeIndexQueryClient({ service, workerFile, requestTimeoutMs: 30000, indexTimeoutMs: 120000 });
    try {
      // 冷建：worker 内 ensure 完成后发 stage:'query'，主线程才切到查询超时预算。
      const search = await client.search(root, 'compute7', { mode: 'symbol', limit: 5, record: false, workspaceId: 'ws-w' });
      expect(search.results.some((r) => r.symbol?.name === 'compute7')).toBe(true);
      const syncSearch = service.search(root, 'compute7', { mode: 'symbol', limit: 5, record: false, workspaceId: 'ws-w' });
      expect(withoutTiming(search)).toEqual(withoutTiming(syncSearch));

      const refs = await client.references(root, 'compute7', { limit: 10, record: false });
      expect(refs.definitions.some((d) => d.name === 'compute7')).toBe(true);
      const ctx = await client.codeContext(root, 'src/mod0007.ts', { symbol: 'compute7', record: false });
      expect(ctx).toContain('compute7');
      const impact = await client.impact(root, { file: 'src/mod0007.ts', record: false });
      expect(impact.targetFile).toBe('src/mod0007.ts');
      const graph = await client.graph(root, { limit: 20, workspaceId: 'ws-w' });
      expect(graph.totalFiles).toBe(24);
      expect(graph.nodes.length).toBeGreaterThan(0);

      // 热搜索：索引已就绪，仍经过 stage:'query' → 终态消息。
      const hot = await client.search(root, 'compute9', { mode: 'symbol', limit: 5, record: false });
      expect(hot.results.some((r) => r.symbol?.name === 'compute9')).toBe(true);
    } finally {
      client.close();
      service.close();
    }
  });

  test('查询阶段超时：requestTimeoutMs 生效并终止线程，之后重新懒启动成功', async () => {
    writeModules(root, 0, 120, true);
    const service = new CodeIndexService(dataDir);
    const client = new CodeIndexQueryClient({ service, workerFile, requestTimeoutMs: 30, indexTimeoutMs: 120000 });
    try {
      // 正则全量扫描 120 个填充文件并触发回溯重行（单行约 1s 量级，合计数秒），
      // 远大于 30ms 的查询超时预算：stage:'query' 后必然先由定时器判定超时并终止线程。
      await expect(client.search(root, '(a+)+z', { mode: 'regex', record: false })).rejects.toThrow(/代码搜索超时/);
    } finally {
      client.close();
    }
    // 线程被终止后重启新的客户端（重新懒启动 worker），索引与查询仍正常。
    const client2 = new CodeIndexQueryClient({ service, workerFile, requestTimeoutMs: 30000, indexTimeoutMs: 120000 });
    try {
      const res = await client2.search(root, 'compute7', { mode: 'symbol', limit: 5, record: false });
      expect(res.results.some((r) => r.symbol?.name === 'compute7')).toBe(true);
    } finally {
      client2.close();
      service.close();
    }
  });

  test('索引阶段超时：indexTimeoutMs 使用区分文案；传 0 不设硬超时且后续冷建成功', async () => {
    writeModules(root, 0, 12);
    const service = new CodeIndexService(dataDir);
    const client = new CodeIndexQueryClient({ service, workerFile, requestTimeoutMs: 30000, indexTimeoutMs: 1 });
    try {
      // 线程启动 + 冷建远慢于 1ms：在索引准备阶段超时，文案与查询超时区分。
      await expect(client.search(root, 'compute1', { mode: 'symbol', limit: 3, record: false })).rejects.toThrow(/代码索引准备超时/);
    } finally {
      client.close();
    }
    const client2 = new CodeIndexQueryClient({ service, workerFile, requestTimeoutMs: 30000, indexTimeoutMs: 0 });
    try {
      const res = await client2.search(root, 'compute1', { mode: 'symbol', limit: 3, record: false });
      expect(res.results.some((r) => r.symbol?.name === 'compute1')).toBe(true);
      expect(service.status(root).files).toBe(12);
    } finally {
      client2.close();
      service.close();
    }
  });

  test('释放窗口内其它 root 的新查询立即被拒绝，不会派发到即将 teardown 的线程上挂起（并发回归）', async () => {
    writeModules(root, 0, 12);
    const otherRoot = path.join(tmp, 'other-repo');
    writeModules(otherRoot, 0, 12);
    // 注入永不 resolve 的 jobRunner：让 startBackgroundSync 走「后台 worker」分支并保持 activeJobs 占用。
    const service = new CodeIndexService(dataDir, { jobRunner: () => new Promise(() => {}) });
    const client = new CodeIndexQueryClient({ service, workerFile, requestTimeoutMs: 30000, indexTimeoutMs: 120000 });
    try {
      // 先查询一次，确保常驻查询线程已启动并持有索引连接（随后的后台同步会先释放它）。
      const warm = await client.search(root, 'compute3', { mode: 'symbol', limit: 5, record: false });
      expect(warm.results.some((r) => r.symbol?.name === 'compute3')).toBe(true);

      // 不 await：startBackgroundSync 同步执行到 await 释放查询线程处，此时维护窗口（releasing）已打开。
      const starting = service.startBackgroundSync(root, { workspaceId: 'ws-bg' }, { force: true });
      // 释放窗口内其它 root 的查询必须立刻 reject（旧实现会把它派发给即将被终止的线程并挂到索引超时）。
      const racing = client.search(otherRoot, 'compute1', { mode: 'symbol', limit: 5, record: false });
      await expect(racing).rejects.toThrow(/查询线程已重置|请重试/);
      const snapshot = await starting;
      expect(snapshot.syncing).toBe(true);
      expect(snapshot.jobMode).toBe('sync');

      // 释放完成后：本 root 因后台任务被拒（后台同步文案），其它 root 可重新懒启动线程并正常查询。
      await expect(client.search(root, 'compute1', { mode: 'symbol', limit: 5, record: false })).rejects.toThrow(/后台同步/);
      const other = await client.search(otherRoot, 'compute2', { mode: 'symbol', limit: 5, record: false });
      expect(other.results.length).toBeGreaterThan(0);
    } finally {
      client.close();
      service.close();
    }
  });
});
