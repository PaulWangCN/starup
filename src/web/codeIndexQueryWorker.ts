/**
 * 代码查询 worker：常驻线程内持有独立的 CodeIndexService（自己的 SQLite 连接与图/Handle 缓存），
 * 执行 search / references / context / impact / graph，把同步全量扫描、解析与图谱编译移出主进程事件循环。
 * 输入 workerData = { dataDir, indexDir }；消息协议 { id, op, root, args } → { id, ok, result } | { id, ok:false, error }。
 */
import { parentPort, workerData } from 'worker_threads';
import {
  CodeIndexService,
  type CodeContextOptions,
  type CodeImpactServiceOptions,
  type CodeReferenceOptions,
  type CodeSearchOptions,
} from './codeIndex';

interface QueryWorkerInit {
  dataDir: string;
  indexDir?: string;
  /** 主线程迁移/重建索引前同步握手：关闭 SQLite 连接后写 1 并唤醒主线程。 */
  syncBuffer?: SharedArrayBuffer;
}

interface QueryWorkerRequest {
  id: number;
  op: 'search' | 'references' | 'context' | 'impact' | 'graph' | 'release';
  root?: string;
  args?: unknown[];
}

const init = (workerData || {}) as Partial<QueryWorkerInit>;
const syncView = init.syncBuffer ? new Int32Array(init.syncBuffer) : null;
let service: CodeIndexService | null = null;

function getService(): CodeIndexService {
  if (!service) {
    if (!init.dataDir) throw new Error('代码查询线程缺少 dataDir');
    service = new CodeIndexService(init.dataDir, init.indexDir ? { indexDir: init.indexDir } : undefined);
  }
  return service;
}

function runRequest(op: QueryWorkerRequest['op'], root: string, args: unknown[]): unknown {
  const svc = getService();
  const optsAt = (index: number) => (args[index] && typeof args[index] === 'object' ? (args[index] as any) : {});
  switch (op) {
    case 'search':
      return svc.search(root, String(args[0] ?? ''), optsAt(1) as CodeSearchOptions);
    case 'references':
      return svc.references(root, String(args[0] ?? ''), optsAt(1) as CodeReferenceOptions);
    case 'context':
      return svc.codeContext(root, String(args[0] ?? ''), optsAt(1) as CodeContextOptions);
    case 'impact':
      return svc.impact(root, optsAt(0) as CodeImpactServiceOptions);
    case 'graph':
      return svc.graph(root, optsAt(0));
    default:
      throw new Error(`不支持的代码查询类型：${String(op)}`);
  }
}

parentPort?.on('message', (msg: QueryWorkerRequest) => {
  if (!msg || typeof msg.id !== 'number') return;
  // 主线程即将迁移/删除索引文件：同步关闭本线程的 SQLite 连接并唤醒等待中的主线程。
  if (msg.op === 'release') {
    try {
      service?.close();
    } catch {
      // ignore
    }
    if (syncView) {
      Atomics.store(syncView, 0, 1);
      Atomics.notify(syncView, 0, 1);
    }
    parentPort?.postMessage({ id: msg.id, ok: true, result: true });
    return;
  }
  let reply: { id: number; ok: boolean; result?: unknown; error?: string };
  try {
    const result = runRequest(msg.op, String(msg.root ?? ''), Array.isArray(msg.args) ? msg.args : []);
    reply = { id: msg.id, ok: true, result };
  } catch (e: any) {
    reply = { id: msg.id, ok: false, error: String(e?.message || e || '代码查询失败').slice(0, 600) };
  }
  parentPort?.postMessage(reply);
});

// 主线程终止线程或端口关闭时释放 SQLite 连接。
parentPort?.on('close', () => {
  try {
    service?.close();
  } catch {
    // ignore
  }
  service = null;
});
